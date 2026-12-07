import "dotenv/config";
import crypto from "crypto";
import express from "express";
import type { Request, Response } from "express";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const OPENROUTER_API_URL = "https://openrouter.ai/api/v1/chat/completions";
const MODEL_NAME = (process.env.OPENROUTER_MODEL || "anthropic/claude-opus-5.5").trim();
const MAX_SITE_PAGES = 6;

interface ImageSlotInput {
  token: string;
  label: string;
  role: string;
}

interface SitePageInput {
  name: string;
  slug: string;
  purpose?: string;
}

interface GenerateSiteBody {
  brandName?: string;
  about?: string;
  tagline?: string;
  servicesText?: string;
  goal?: string;
  stylePref?: string;
  accentColor?: string;
  contactInfo?: string;
  location?: string;
  selectedDomain?: string;
  sections?: string[];
  language?: string;
  extraNotes?: string;
  siteMode?: "landing" | "multipages";
  sitePages?: SitePageInput[];
  imageSlots?: ImageSlotInput[];
}

interface RefineSiteBody {
  currentHtml?: string;
  instruction?: string;
  projectName?: string;
  customDomain?: string;
  imageSlots?: ImageSlotInput[];
}

interface GeneratePageBody {
  referenceHtml?: string;
  newPageName?: string;
  newPageSlug?: string;
  newPageDescription?: string;
  existingPages?: Array<{ name: string; slug: string }>;
  projectName?: string;
  customDomain?: string;
  imageSlots?: ImageSlotInput[];
}

class ApiError extends Error {
  statusCode: number;
  constructor(message: string, statusCode = 500) {
    super(message);
    this.statusCode = statusCode;
  }
}

function getOpenRouterApiKey(): string {
  const apiKey = process.env.OPENROUTER_API_KEY?.trim();
  if (!apiKey) {
    throw new ApiError(
      "No se encontró la clave API de OpenRouter (OPENROUTER_API_KEY) en el servidor. Configúrala en Settings > Secrets.",
      500
    );
  }
  return apiKey;
}

function extractOpenRouterError(err: unknown): { status: number; message: string } {
  const raw = err instanceof Error ? err.message : String(err || "Error desconocido");
  const statusMatch = raw.match(/\b(400|401|402|403|404|429|500|502|503|504)\b/);
  const statusFromErr =
    (err as { status?: number; statusCode?: number } | null)?.statusCode ||
    (err as { status?: number } | null)?.status ||
    (statusMatch ? Number(statusMatch[1]) : 500);

  if (statusFromErr === 401 || statusFromErr === 403 || /invalid.*key|unauthorized|auth/i.test(raw)) {
    return {
      status: statusFromErr === 403 ? 403 : 401,
      message:
        "La clave API de OpenRouter fue rechazada. Verifica OPENROUTER_API_KEY en Settings > Secrets.",
    };
  }
  if (statusFromErr === 402 || /insufficient.*credit|payment/i.test(raw)) {
    return {
      status: 402,
      message:
        "Tu cuenta de OpenRouter no tiene créditos suficientes para ejecutar este modelo. Revisa tu saldo en OpenRouter.",
    };
  }
  if (statusFromErr === 429 || /rate.*limit|too many/i.test(raw)) {
    return {
      status: 429,
      message:
        "Se alcanzó temporalmente el límite de solicitudes en OpenRouter. Intenta nuevamente en unos segundos.",
    };
  }
  if (statusFromErr === 404 || /not found|no endpoints/i.test(raw)) {
    return {
      status: 404,
      message: `El modelo configurado (${MODEL_NAME}) no estuvo disponible en OpenRouter.`,
    };
  }
  if (/unterminated string|unexpected end of json|json\.parse|syntaxerror/i.test(raw)) {
    return {
      status: 502,
      message:
        "La respuesta de la IA se cortó antes de completarse. Intenta generar nuevamente o reduce la cantidad de secciones.",
    };
  }
  return {
    status: statusFromErr >= 400 && statusFromErr < 600 ? statusFromErr : 500,
    message: raw,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function generateWithRetry<T>(
  fn: (attempt: number) => Promise<T>,
  maxAttempts = 3
): Promise<T> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      lastError = err;
      const status = (err as { statusCode?: number } | null)?.statusCode;
      const msg = err instanceof Error ? err.message : String(err || "");
      const retryable =
        status === 429 ||
        (typeof status === "number" && status >= 500) ||
        /\b(429|500|502|503|504)\b|fetch|network|timeout/i.test(msg);
      if (!retryable || attempt >= maxAttempts) break;
      await sleep(750 * Math.pow(2, attempt - 1));
    }
  }
  throw lastError;
}

function extractMessageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object" && "text" in part) {
          return String((part as { text?: unknown }).text || "");
        }
        return "";
      })
      .join("");
  }
  return "";
}

function sanitizeJsonControlChars(input: string): string {
  let out = "";
  let inString = false;
  let escaped = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (escaped) {
      out += ch;
      escaped = false;
      continue;
    }
    if (inString) {
      if (ch === "\\") {
        out += ch;
        escaped = true;
        continue;
      }
      if (ch === '"') {
        out += ch;
        inString = false;
        continue;
      }
      const code = ch.charCodeAt(0);
      if (ch === "\n") {
        out += "\\n";
        continue;
      }
      if (ch === "\r") {
        out += "\\r";
        continue;
      }
      if (ch === "\t") {
        out += "\\t";
        continue;
      }
      if (code < 0x20) {
        out += `\\u${code.toString(16).padStart(4, "0")}`;
        continue;
      }
      out += ch;
    } else {
      if (ch === '"') inString = true;
      out += ch;
    }
  }

  return out;
}

function extractBalancedJsonObject(input: string): string | null {
  const start = input.indexOf("{");
  if (start < 0) return null;

  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = start; i < input.length; i++) {
    const ch = input[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inString) {
      if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0) {
        return input.slice(start, i + 1);
      }
    }
  }
  return null;
}

function trySalvageTruncatedJson<T>(input: string): T | null {
  const start = input.indexOf("{");
  if (start < 0) return null;
  let fragment = sanitizeJsonControlChars(input.slice(start).trim());

  let inString = false;
  let escaped = false;
  const stack: string[] = [];

  for (let i = 0; i < fragment.length; i++) {
    const ch = fragment[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inString) {
      if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      stack.push("}");
    } else if (ch === "[") {
      stack.push("]");
    } else if (ch === "}" || ch === "]") {
      if (stack.length > 0) stack.pop();
    }
  }

  if (escaped) {
    fragment = fragment.slice(0, -1);
  }
  if (inString) {
    fragment += '"';
  }
  fragment = fragment.replace(/,\s*$/, "");

  const closers = stack.reverse().join("");
  const candidate = `${fragment}${closers}`;

  try {
    const parsed = JSON.parse(candidate) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return null;
    if (typeof parsed.html === "string") {
      const htmlVal = parsed.html;
      const hasClosingHtml = /<\/html>/i.test(htmlVal);
      const hasClosingBody = /<\/body>/i.test(htmlVal);
      if (hasClosingHtml) {
        return parsed as T;
      }
      if (hasClosingBody && htmlVal.length > 800) {
        parsed.html = `${htmlVal}\n</html>`;
        return parsed as T;
      }
      return null;
    }
    return parsed as T;
  } catch {
    return null;
  }
}

function parseModelJson<T>(rawText: string, finishReason?: string | null): T {
  let cleaned = String(rawText || "").trim();
  cleaned = cleaned
    .replace(/^```json\s*/i, "")
    .replace(/^```\s*/i, "")
    .replace(/```\s*$/i, "")
    .trim();

  const candidates: string[] = [cleaned];
  const balanced = extractBalancedJsonObject(cleaned);
  if (balanced && balanced !== cleaned) candidates.push(balanced);

  const sanitizedBalanced = sanitizeJsonControlChars(balanced || cleaned);
  if (sanitizedBalanced !== cleaned && sanitizedBalanced !== balanced) {
    candidates.push(sanitizedBalanced);
  }

  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate) as T;
    } catch {
      // Try next candidate
    }
  }

  const salvaged = trySalvageTruncatedJson<T>(cleaned);
  if (salvaged) {
    return salvaged;
  }

  if (finishReason === "length") {
    throw new ApiError(
      "La respuesta de la IA alcanzó el límite de tokens antes de completar el HTML. Reintentando...",
      502
    );
  }

  throw new ApiError(
    "La respuesta de la IA llegó incompleta antes de cerrar el JSON. Reintentando...",
    502
  );
}

async function readOpenRouterStream(
  resp: globalThis.Response,
  onChunkProgress?: (charsReceived: number) => void,
  resetChunkTimeout?: () => void
): Promise<{ content: string; finishReason: string | null }> {
  const reader = resp.body?.getReader();
  if (!reader) {
    throw new ApiError("El servidor de IA no devolvió stream de lectura.", 502);
  }
  const decoder = new TextDecoder();
  let buffer = "";
  let rawContent = "";
  let finishReason: string | null = null;
  let lastProgressAt = 0;

  const processLine = (rawLine: string): boolean => {
    const line = rawLine.trim();
    if (!line || line.startsWith(":") || !line.startsWith("data:")) {
      return false;
    }
    const dataStr = line.slice(5).trim();
    if (dataStr === "[DONE]") {
      return true;
    }
    try {
      const chunk = JSON.parse(dataStr) as {
        error?: { message?: string; code?: number };
        choices?: Array<{
          finish_reason?: string | null;
          delta?: { content?: unknown };
          message?: { content?: unknown };
        }>;
      };
      if (chunk.error) {
        throw new ApiError(
          chunk.error.message || "Error durante la transmisión desde OpenRouter.",
          chunk.error.code || 502
        );
      }
      const choice = chunk.choices?.[0];
      if (choice?.finish_reason) {
        finishReason = choice.finish_reason;
      }
      const deltaText = extractMessageText(choice?.delta?.content ?? choice?.message?.content);
      if (deltaText) {
        rawContent += deltaText;
        const now = Date.now();
        if (onChunkProgress && now - lastProgressAt >= 450) {
          lastProgressAt = now;
          onChunkProgress(rawContent.length);
        }
      }
    } catch (err) {
      if (err instanceof ApiError) throw err;
    }
    return false;
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    resetChunkTimeout?.();
    buffer += decoder.decode(value, { stream: true });

    let nlIndex = buffer.indexOf("\n");
    while (nlIndex !== -1) {
      const line = buffer.slice(0, nlIndex);
      buffer = buffer.slice(nlIndex + 1);
      if (processLine(line)) {
        return { content: rawContent.trim(), finishReason };
      }
      nlIndex = buffer.indexOf("\n");
    }
  }

  buffer += decoder.decode();
  if (buffer.trim()) {
    for (const trailingLine of buffer.split("\n")) {
      if (processLine(trailingLine)) break;
    }
  }

  return { content: rawContent.trim(), finishReason };
}

async function callOpenRouterJson<T>(params: {
  systemInstruction: string;
  userPrompt: string;
  schemaName: string;
  schema: Record<string, unknown>;
  maxTokens?: number;
  onChunkProgress?: (charsReceived: number) => void;
}): Promise<T> {
  const apiKey = getOpenRouterApiKey();
  const referer = (process.env.APP_URL || "https://webfactory.local").trim();

  return generateWithRetry(async (attempt) => {
    const controller = new AbortController();
    const overallTimer = setTimeout(() => controller.abort(), 210_000);
    let inactivityTimer: ReturnType<typeof setTimeout> | null = null;
    const resetChunkTimeout = () => {
      if (inactivityTimer) clearTimeout(inactivityTimer);
      inactivityTimer = setTimeout(() => controller.abort(), 85_000);
    };
    resetChunkTimeout();

    const baseTokens = params.maxTokens || 16000;
    const effectiveMaxTokens =
      attempt > 1 ? Math.min(24000, Math.round(baseTokens * 1.3)) : baseTokens;
    const retryNote =
      attempt > 1
        ? "\n\nIMPORTANTE EN ESTE REINTENTO: Mantén el CSS, SVGs y script limpios y compactos (sin estilos ni SVG excesivamente largos) para asegurar que el JSON completo cierre correctamente con </html>."
        : "";

    try {
      const resp = await fetch(OPENROUTER_API_URL, {
        method: "POST",
        signal: controller.signal,
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
          "HTTP-Referer": referer,
          "X-Title": "WebFactory Studio",
        },
        body: JSON.stringify({
          model: MODEL_NAME,
          stream: true,
          max_tokens: effectiveMaxTokens,
          temperature: attempt > 1 ? 0.55 : 0.7,
          messages: [
            { role: "system", content: params.systemInstruction },
            { role: "user", content: `${params.userPrompt}${retryNote}` },
          ],
          response_format: {
            type: "json_schema",
            json_schema: {
              name: params.schemaName,
              strict: true,
              schema: params.schema,
            },
          },
        }),
      });

      if (!resp.ok) {
        const errPayload = (await resp.json().catch(() => ({}))) as {
          error?: { message?: string; code?: number };
        };
        const errMsg = errPayload?.error?.message || `Error HTTP ${resp.status} de OpenRouter.`;
        throw new ApiError(errMsg, resp.status);
      }

      const contentType = String(resp.headers.get("content-type") || "").toLowerCase();
      let rawContent = "";
      let finishReason: string | null = null;

      if (contentType.includes("text/event-stream")) {
        const streamed = await readOpenRouterStream(resp, params.onChunkProgress, resetChunkTimeout);
        rawContent = streamed.content;
        finishReason = streamed.finishReason;
      } else {
        const payload = (await resp.json().catch(() => ({}))) as {
          error?: { message?: string; code?: number };
          choices?: Array<{ finish_reason?: string | null; message?: { content?: unknown } }>;
        };
        if (payload?.error) {
          throw new ApiError(payload.error.message || "Error de OpenRouter.", payload.error.code || 502);
        }
        finishReason = payload?.choices?.[0]?.finish_reason || null;
        rawContent = extractMessageText(payload?.choices?.[0]?.message?.content).trim();
      }

      if (!rawContent) {
        throw new ApiError("OpenRouter devolvió una respuesta vacía.", 502);
      }

      return parseModelJson<T>(rawContent, finishReason);
    } catch (err) {
      if ((err as { name?: string } | null)?.name === "AbortError") {
        throw new ApiError("La respuesta de IA tardó demasiado tiempo (timeout). Reintentando...", 504);
      }
      throw err;
    } finally {
      clearTimeout(overallTimer);
      if (inactivityTimer) clearTimeout(inactivityTimer);
    }
  }, 2);
}

const STYLE_DIRECTIONS: Record<string, string> = {
  auto: "Elige la mejor dirección estética acorde al rubro (editorial premium, moderna o tecnológica), con alto contraste, jerarquía tipográfica clara y acabados refinados.",
  futuristic_3d:
    "Estética futurista 3D premium con iluminación ambiental, glassmorphism, figuras SVG/CSS tridimensionales con profundidad, brillo sutil y animaciones fluidas.",
  tech_dark:
    "Estética oscura tecnológica de alto impacto (negro profundo, acentos neón luminosos, retículas sutiles, tarjetas translúcidas y visualización moderna).",
  editorial_luxury:
    "Estética editorial de lujo minimalista, amplio espacio en blanco, tipografía serif/sans contrastada, marcos limpios y sensación de boutique internacional.",
  corporate_clean:
    "Estética corporativa sólida y confiable, estructura B2B clara, métricas destacadas, tarjetas con bordes definidos y alta legibilidad.",
};

const RESPONSIVE_GUARD_STYLE = `<style id="wf-responsive-guard">
*, *::before, *::after { box-sizing: border-box; }
html, body { max-width: 100%; overflow-x: clip; }
img, svg, video, canvas, iframe { max-width: 100%; }
img { height: auto; }
@media (max-width: 900px) {
  [style*="grid-template-columns"] { grid-template-columns: repeat(auto-fit, minmax(min(100%, 260px), 1fr)) !important; }
  table { display: block; max-width: 100%; overflow-x: auto; -webkit-overflow-scrolling: touch; }
}
@media (max-width: 640px) {
  section, header, footer, main { max-width: 100%; }
  h1 { font-size: clamp(1.7rem, 7vw, 2.75rem); line-height: 1.15; }
  h2 { font-size: clamp(1.35rem, 5.5vw, 2.1rem); line-height: 1.2; }
  pre, code { white-space: pre-wrap; word-break: break-word; }
}
</style>`;

function ensureResponsiveHtml(html: string): string {
  let out = html;
  if (!/<meta[^>]+name=["']viewport["']/i.test(out)) {
    const vp = '<meta name="viewport" content="width=device-width, initial-scale=1.0" />';
    if (/<head[^>]*>/i.test(out)) {
      out = out.replace(/<head([^>]*)>/i, `<head$1>\n  ${vp}`);
    }
  }
  if (!out.includes('id="wf-responsive-guard"')) {
    if (/<\/head>/i.test(out)) {
      out = out.replace(/<\/head>/i, `${RESPONSIVE_GUARD_STYLE}\n</head>`);
    } else {
      out = `${RESPONSIVE_GUARD_STYLE}\n${out}`;
    }
  }
  return out;
}

function sanitizeGeneratedHtml(rawHtml: string): string {
  const cleaned = String(rawHtml || "")
    .replace(/^```html\s*/i, "")
    .replace(/^```\s*/i, "")
    .replace(/```\s*$/i, "")
    .trim();
  if (!cleaned) return "";
  const full = /<html[\s>]/i.test(cleaned)
    ? cleaned
    : `<!doctype html>\n<html lang="es">\n<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"></head>\n<body>\n${cleaned}\n</body>\n</html>`;
  return ensureResponsiveHtml(full);
}

function slugifyServer(txt: string): string {
  return (
    String(txt || "pagina")
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "pagina"
  );
}

type ProgressCallback = (step: string, progress: number) => void;

interface AiJob {
  id: string;
  kind: "generate-site" | "generate-page" | "refine-site";
  status: "queued" | "running" | "completed" | "failed";
  step: string;
  progress: number;
  createdAt: number;
  updatedAt: number;
  result?: unknown;
  error?: string;
  statusCode?: number;
}

const JOB_TTL_MS = 15 * 60 * 1000;
const aiJobs = new Map<string, AiJob>();

function cleanupExpiredJobs(): void {
  const now = Date.now();
  for (const [id, job] of aiJobs.entries()) {
    if (now - job.updatedAt > JOB_TTL_MS) {
      aiJobs.delete(id);
    }
  }
  while (aiJobs.size > 180) {
    const oldestKey = aiJobs.keys().next().value;
    if (!oldestKey) break;
    aiJobs.delete(oldestKey);
  }
}

function createAiJob(kind: AiJob["kind"], initialStep: string): AiJob {
  cleanupExpiredJobs();
  const id = crypto.randomUUID();
  const now = Date.now();
  const job: AiJob = {
    id,
    kind,
    status: "queued",
    step: initialStep,
    progress: 5,
    createdAt: now,
    updatedAt: now,
  };
  aiJobs.set(id, job);
  return job;
}

function updateAiJob(job: AiJob, step: string, progress: number): void {
  job.status = "running";
  job.step = step;
  job.progress = Math.max(0, Math.min(99, Math.round(progress)));
  job.updatedAt = Date.now();
}

async function executeGeneratePage(
  body: GeneratePageBody,
  onProgress?: ProgressCallback
): Promise<{ name: string; slug: string; html: string }> {
  const referenceHtml = String(body.referenceHtml || "").trim();
  const newPageName = String(body.newPageName || "").trim();

  if (!referenceHtml || !newPageName) {
    throw new ApiError("Debes indicar el nombre de la nueva página y tener una página base del sitio.", 400);
  }

  const existingPages = Array.isArray(body.existingPages) ? body.existingPages.slice(0, MAX_SITE_PAGES) : [];
  if (existingPages.length >= MAX_SITE_PAGES) {
    throw new ApiError(`Se alcanzó el máximo permitido de ${MAX_SITE_PAGES} páginas distintas por sitio web.`, 400);
  }

  const newPageSlug = slugifyServer(body.newPageSlug || newPageName);
  const imageSlots = Array.isArray(body.imageSlots) ? body.imageSlots.slice(0, 10) : [];
  const extraImagesNote = imageSlots.length
    ? `\nPuedes insertar estas imágenes subidas usando su token exacto en src:\n${imageSlots
        .map((s) => `- ${s.token} (${s.role}: ${s.label})`)
        .join("\n")}`
    : "";

  const preservedDataUrls: string[] = [];
  const compactRefHtml = referenceHtml.replace(/data:image\/[a-zA-Z0-9+.-]+;base64,[A-Za-z0-9+/=]+/g, (match) => {
    const idx = preservedDataUrls.length;
    preservedDataUrls.push(match);
    return `__WF_PRESERVED_DATA_IMG_${idx}__`;
  });

  const navPagesList = [
    ...existingPages.map((p) => `- ${p.name}: ${p.slug === "index" ? "index.html" : `${p.slug}.html`}`),
    `- ${newPageName}: ${newPageSlug}.html (PÁGINA NUEVA ACTUAL)`,
  ].join("\n");

  onProgress?.(`Diseñando página "${newPageName}" con el mismo estilo...`, 18);

  const systemInstruction = `Eres un director de diseño web senior experto.
Recibirás el HTML de referencia de un sitio web existente y deberás crear UNA NUEVA PÁGINA ("${newPageName}") a partir de ese mismo diseño.

REGLAS ESTRICTAS:
1. Mantén exactamente la misma identidad visual del HTML de referencia: variables CSS, paleta de colores, tipografías, header/navbar, menú móvil y footer.
2. En el navbar y footer incluye enlaces relativos coherentes entre todas las páginas del sitio:\n${navPagesList}
3. Crea contenido 100% nuevo, limpio y específico para la página "${newPageName}" (${body.newPageDescription || "secciones completas acordes al nombre de la página"}), sin duplicar el cuerpo del inicio. Tamaño objetivo limpio: ~8KB–14KB.
4. Conserva todos los atributos data-wf-edit, data-wf-type y data-wf-label en los elementos nuevos y existentes para que sea editable visualmente.
5. Mantén responsividad móvil/tablet/desktop y visibilidad inmediata (opacity: 1, nunca secciones ocultas esperando scroll).
6. Devuelve ÚNICAMENTE JSON válido con "name", "slug" y "html" (documento HTML5 completo sin markdown).`;

  const parsed = await callOpenRouterJson<{ name?: string; slug?: string; html?: string }>({
    systemInstruction,
    userPrompt: `Proyecto: ${body.projectName || "Sitio web"}${body.customDomain ? ` (${body.customDomain})` : ""}
Nueva página a crear: ${newPageName} (archivo: ${newPageSlug}.html)
Qué debe incluir esta página: ${body.newPageDescription || `Contenido completo y profesional para la sección ${newPageName} del sitio.`}${extraImagesNote}

HTML DE REFERENCIA (copia su estilo, CSS, navbar y footer):
${compactRefHtml.slice(0, 32000)}`,
    maxTokens: 14000,
    schemaName: "generated_subpage",
    schema: {
      type: "object",
      additionalProperties: false,
      properties: {
        name: { type: "string" },
        slug: { type: "string" },
        html: { type: "string" },
      },
      required: ["name", "slug", "html"],
    },
    onChunkProgress: (chars) => {
      const kb = (chars / 1024).toFixed(1);
      const pct = Math.min(90, 22 + Math.round((chars / 12000) * 65));
      onProgress?.(`Escribiendo página "${newPageName}" (${kb} KB)...`, pct);
    },
  });

  let html = sanitizeGeneratedHtml(parsed.html || "");
  preservedDataUrls.forEach((dataUrl, idx) => {
    html = html.replaceAll(`__WF_PRESERVED_DATA_IMG_${idx}__`, dataUrl);
  });

  if (!html || html.length < 350) {
    throw new ApiError("No se pudo generar el contenido completo de la nueva página.", 502);
  }

  onProgress?.(`Página "${newPageName}" lista.`, 98);

  return {
    name: (parsed.name || newPageName).slice(0, 80),
    slug: newPageSlug,
    html,
  };
}

async function executeGenerateSite(
  body: GenerateSiteBody,
  onProgress?: ProgressCallback
): Promise<{
  title: string;
  description: string;
  html: string;
  pages: Array<{ name: string; slug: string; isHome: boolean; html: string }>;
}> {
  const brandName = String(body.brandName || "").trim();
  const about = String(body.about || "").trim();

  if (!about || !brandName) {
    throw new ApiError(
      "Faltan datos obligatorios: describe de qué trata tu sitio web e indica el nombre de tu marca.",
      400
    );
  }

  const styleKey = String(body.stylePref || "auto");
  const styleDesc = STYLE_DIRECTIONS[styleKey] || STYLE_DIRECTIONS.auto;
  const accentColor = /^#[0-9a-f]{3,8}$/i.test(String(body.accentColor || ""))
    ? String(body.accentColor)
    : "#7041B8";
  const contactInfo = String(body.contactInfo || "").trim();
  const contactDigits = contactInfo.replace(/\D+/g, "");
  const sections =
    Array.isArray(body.sections) && body.sections.length
      ? body.sections.join(", ")
      : "Hero principal, Servicios o Productos, Sobre la marca, Galería o Casos, Precios o Planes, Testimonios, Contacto/Reservas y Footer";
  const imageSlots = Array.isArray(body.imageSlots) ? body.imageSlots.slice(0, 12) : [];

  const siteMode = body.siteMode === "multipages" ? "multipages" : "landing";
  let normalizedPages: SitePageInput[] = [];
  if (siteMode === "multipages" && Array.isArray(body.sitePages) && body.sitePages.length > 0) {
    const seen = new Set<string>();
    for (const p of body.sitePages.slice(0, MAX_SITE_PAGES)) {
      const name = String(p?.name || "").trim().slice(0, 60);
      if (!name) continue;
      const isFirst = normalizedPages.length === 0;
      let slug = isFirst ? "index" : slugifyServer(p?.slug || name);
      if (seen.has(slug)) slug = `${slug}-${normalizedPages.length + 1}`;
      seen.add(slug);
      normalizedPages.push({ name: isFirst && !p?.name ? "Inicio" : name, slug, purpose: p?.purpose });
    }
  }
  if (!normalizedPages.length) {
    normalizedPages = [{ name: "Inicio", slug: "index" }];
  }
  const isMultiPage = siteMode === "multipages" && normalizedPages.length > 1;

  const imagePromptBlock = imageSlots.length
    ? `IMÁGENES SUBIDAS POR EL USUARIO (OBLIGATORIO INSERTARLAS EN <img> CON SU TOKEN EXACTO EN src):\n${imageSlots
        .map((s, i) => `- Token ${i + 1}: src="${s.token}" | Rol sugerido: ${s.role} | Descripción/archivo: ${s.label}`)
        .join("\n")}\nNO cambies ni alteres el texto literal {{USER_IMG_...}} en el atributo src de esos <img>.`
    : `El usuario no subió fotos propias. No inventes URLs externas de bancos de imágenes que puedan fallar; en su lugar diseña ilustraciones SVG geométricas/3D inline con <svg> o composiciones visuales CSS de alta calidad, y deja elementos <svg data-wf-type="3d"> listos para editar.`;

  const commonRules = `REGLAS ESTRICTAS DE ARQUITECTURA Y EDICIÓN:
1. No uses plantillas genéricas ni menciones "WebFactory" ni "AI generated" en el contenido visible.
2. Todo elemento editable clave DEBE tener atributos data-wf-edit="id_unico" + data-wf-type="..." + data-wf-label="Etiqueta clara en español":
   - Textos/títulos/párrafos/badges: data-wf-type="text"
   - Enlaces y botones <a> (navbar links, CTAs, footer links): data-wf-type="link"
   - Imágenes <img>: data-wf-type="image"
   - Precios visibles (ej. "$29.990", "$149/mes"): data-wf-type="price"
   - Figuras decorativas/3D inline <svg> o elementos visuales 3D: data-wf-type="3d" data-wf-scale="1" data-wf-glow="${accentColor}"
   - Botones/formularios de WhatsApp: data-wf-type="whatsapp"${contactDigits.length >= 8 ? ` data-wf-whatsapp="${contactDigits}"` : ""}
3. RESPONSIVE Y VISIBILIDAD INMEDIATA OBLIGATORIA:
   - Usa CSS moderno (Grid, Flexbox, clamp(), media queries @media (max-width: 900px) y @media (max-width: 600px)).
   - Incluye barra de navegación responsive con botón hamburguesa funcional en móvil en <script>.
   - Evita cualquier desbordamiento horizontal (box-sizing: border-box; img { max-width: 100%; height: auto; }).
   - CRÍTICO: NUNCA dejes secciones, tarjetas o elementos con opacity: 0, visibility: hidden o display: none esperando scroll o IntersectionObserver (mantén opacity: 1 por defecto para que todo el sitio sea 100% visible al instante en cualquier pantalla o iframe). Todo el contenido debe venir directamente renderizado en el HTML.
4. INTERACTIVIDAD REAL:
   - En <script> incluye: toggle menú móvil y formulario de contacto/reserva funcional que muestre confirmación visual en la página (sin usar window.alert) y, si hay WhatsApp configurado (${contactDigits || "opcional"}), abra/arme enlace https://wa.me/... usando el atributo data-wf-whatsapp actual del elemento. No escribas literalmente "</script>" dentro de strings JS.`;

  const baseSpecs = `1. MARCA / NOMBRE: ${brandName}
2. QUÉ ES EL NEGOCIO / PROPÓSITO: ${about}
3. TITULAR PRINCIPAL / LEMA: ${body.tagline || `Propuesta principal para ${brandName}`}
4. SERVICIOS O PRODUCTOS PRINCIPALES: ${body.servicesText || "Presentar oferta principal con beneficios claros y precios orientativos."}
5. OBJETIVO PRINCIPAL DE CONVERSIÓN: ${body.goal || "Contactar o reservar cita"}
6. DIRECCIÓN ESTÉTICA: ${styleDesc}
7. COLOR ACENTO PRINCIPAL: ${accentColor}
8. CONTACTO / WHATSAPP / EMAIL: ${contactInfo || "Formulario web de contacto"}
9. UBICACIÓN / CIUDAD: ${body.location || "Atención online y presencial"}
10. DOMINIO ELEGIDO: ${body.selectedDomain || "Por definir"}
11. SECCIONES CLAVE A INCLUIR: ${sections}
12. IDIOMA DEL SITIO: ${body.language || "Español"}
${body.extraNotes ? `13. NOTAS ADICIONALES: ${body.extraNotes}` : ""}

${imagePromptBlock}`;

  if (isMultiPage) {
    const navListing = normalizedPages
      .map(
        (p, idx) =>
          `- ${p.name}: href="${p.slug === "index" ? "index.html" : `${p.slug}.html`}"${idx === 0 ? " (Página principal)" : ""}`
      )
      .join("\n");

    onProgress?.(`Diseñando página principal (${normalizedPages[0].name}, 1 de ${normalizedPages.length})...`, 12);

    const homeSystemInstruction = `Eres un director de diseño web senior y desarrollador frontend experto.
Tu misión es crear la PÁGINA PRINCIPAL (Inicio / index.html) de un sitio web multi-página de ${normalizedPages.length} páginas para "${brandName}", con identidad visual memorable, responsive y 100% editable.

${commonRules}
5. NAVEGACIÓN MULTI-PÁGINA OBLIGATORIA:
   - En el <header>/<nav> y en el <footer> incluye enlaces relativos exactos a TODAS las páginas del sitio:\n${navListing}
6. Devuelve ÚNICAMENTE JSON válido con "title", "description" y "html" (documento HTML5 completo <!doctype html><html lang="...">...</html> sin markdown).
7. Código limpio, bien estructurado y conciso (~10KB a 16KB sin relleno innecesario).`;

    const homeUserPrompt = `Crea la página principal (index.html) de ${brandName}:

${baseSpecs}

Asegúrate de incluir el menú de navegación conectado hacia todas las páginas (${normalizedPages.map((p) => p.name).join(", ")}) y todos los atributos data-wf-edit.`;

    const homeParsed = await callOpenRouterJson<{ title?: string; description?: string; html?: string }>({
      systemInstruction: homeSystemInstruction,
      userPrompt: homeUserPrompt,
      maxTokens: 16000,
      schemaName: "generated_multipage_home",
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          title: { type: "string" },
          description: { type: "string" },
          html: { type: "string" },
        },
        required: ["title", "description", "html"],
      },
      onChunkProgress: (chars) => {
        const kb = (chars / 1024).toFixed(1);
        const pct = Math.min(40, 14 + Math.round((chars / 14000) * 26));
        onProgress?.(`Escribiendo página principal (${kb} KB)...`, pct);
      },
    });

    const homeHtml = sanitizeGeneratedHtml(homeParsed.html || "");
    if (!homeHtml || homeHtml.length < 400) {
      throw new ApiError("La página principal generada no tuvo contenido suficiente.", 502);
    }

    const pagesResult: Array<{ name: string; slug: string; isHome: boolean; html: string }> = [
      { name: normalizedPages[0].name, slug: "index", isHome: true, html: homeHtml },
    ];

    const subpages = normalizedPages.slice(1);
    const existingListForNav = normalizedPages.map((p) => ({ name: p.name, slug: p.slug }));
    let completedSubpages = 0;

    // Generate remaining pages in parallel batches of 2 so generation is fast & reliable
    for (let i = 0; i < subpages.length; i += 2) {
      const batch = subpages.slice(i, i + 2);
      const batchNames = batch.map((b) => b.name).join(" y ");
      const basePct = 42 + Math.round((completedSubpages / subpages.length) * 52);
      onProgress?.(
        `Creando páginas internas (${completedSubpages + 1}–${Math.min(subpages.length, completedSubpages + batch.length)} de ${subpages.length}): ${batchNames}...`,
        basePct
      );

      const batchResults = await Promise.all(
        batch.map((sub) =>
          executeGeneratePage({
            referenceHtml: homeHtml,
            newPageName: sub.name,
            newPageSlug: sub.slug,
            newPageDescription:
              sub.purpose ||
              `Página "${sub.name}" de ${brandName}. Contexto del negocio: ${about}. Servicios/oferta: ${body.servicesText || "oferta principal"}. Contacto: ${contactInfo || "formulario web"}.`,
            existingPages: existingListForNav,
            projectName: brandName,
            customDomain: body.selectedDomain || "",
            imageSlots,
          })
        )
      );

      for (const generatedSub of batchResults) {
        pagesResult.push({
          name: generatedSub.name,
          slug: generatedSub.slug,
          isHome: false,
          html: generatedSub.html,
        });
        completedSubpages++;
      }
    }

    onProgress?.("Sitio multi-página completado.", 99);

    return {
      title: homeParsed.title || brandName,
      description: homeParsed.description || about.slice(0, 180),
      html: pagesResult[0].html,
      pages: pagesResult,
    };
  }

  // Modo Landing Page (1 página)
  onProgress?.(`Diseñando Landing Page para "${brandName}"...`, 15);

  const systemInstruction = `Eres un director de diseño web senior y desarrollador frontend experto.
Tu misión es crear desde cero una LANDING PAGE única, impactante, completamente responsive y 100% editable visualmente en un único documento HTML5 (con <style> y <script> internos).

${commonRules}
5. Devuelve ÚNICAMENTE JSON válido que cumpla exactamente el schema con las claves "title", "description" y "html" (documento HTML5 completo <!doctype html><html lang="...">...</html> sin markdown ni fences).
6. Tamaño objetivo del HTML: entre 10KB y 18KB bien estructurado, rico visualmente y limpio sin código repetitivo.`;

  const userPrompt = `Crea una Landing Page completa y original con las siguientes especificaciones del cliente:

${baseSpecs}

Genera un diseño visualmente memorable, acorde a la marca, con todas las secciones solicitadas y todos los elementos etiquetados con data-wf-edit para su edición visual inmediata.`;

  const parsed = await callOpenRouterJson<{ title?: string; description?: string; html?: string }>({
    systemInstruction,
    userPrompt,
    maxTokens: 16000,
    schemaName: "generated_website",
    schema: {
      type: "object",
      additionalProperties: false,
      properties: {
        title: { type: "string", description: "Título del documento HTML" },
        description: { type: "string", description: "Resumen corto del sitio generado" },
        html: {
          type: "string",
          description: "Código completo HTML5 con <style>, <script> y atributos data-wf-edit",
        },
      },
      required: ["title", "description", "html"],
    },
    onChunkProgress: (chars) => {
      const kb = (chars / 1024).toFixed(1);
      const pct = Math.min(92, 18 + Math.round((chars / 16000) * 74));
      onProgress?.(`Generando código y diseño de "${brandName}" (${kb} KB)...`, pct);
    },
  });

  const html = sanitizeGeneratedHtml(parsed.html || "");
  if (!html || html.length < 400) {
    throw new ApiError("El HTML generado no tiene contenido suficiente.", 502);
  }

  onProgress?.("Landing Page lista.", 99);

  return {
    title: parsed.title || brandName,
    description: parsed.description || about.slice(0, 180),
    html,
    pages: [{ name: "Inicio", slug: "index", isHome: true, html }],
  };
}

async function executeRefineSite(
  body: RefineSiteBody,
  onProgress?: ProgressCallback
): Promise<{ summary: string; html: string }> {
  const currentHtml = String(body.currentHtml || "").trim();
  const instruction = String(body.instruction || "").trim();

  if (!currentHtml || !instruction) {
    throw new ApiError("Debes proporcionar el HTML actual y la instrucción de cambio que deseas aplicar.", 400);
  }

  const imageSlots = Array.isArray(body.imageSlots) ? body.imageSlots.slice(0, 10) : [];
  const extraImagesNote = imageSlots.length
    ? `\nSi agregas nuevas imágenes, puedes usar estos marcadores exactos en src:\n${imageSlots
        .map((s) => `- ${s.token} (${s.role}: ${s.label})`)
        .join("\n")}`
    : "";

  const preservedDataUrls: string[] = [];
  const compactHtml = currentHtml.replace(/data:image\/[a-zA-Z0-9+.-]+;base64,[A-Za-z0-9+/=]+/g, (match) => {
    const idx = preservedDataUrls.length;
    preservedDataUrls.push(match);
    return `__WF_PRESERVED_DATA_IMG_${idx}__`;
  });

  onProgress?.("Analizando página y preparando cambios...", 16);

  const systemInstruction = `Eres un editor experto de diseño web HTML/CSS/JS.
Recibirás el código HTML actual de un sitio web y una instrucción de cambio del usuario.
Aplica exactamente el cambio solicitado manteniendo intactos:
1. Todos los marcadores __WF_PRESERVED_DATA_IMG_n__ exactamente donde correspondan.
2. La responsividad móvil, tablet y escritorio y visibilidad inmediata (sin dejar secciones en opacity: 0 esperando scroll).
3. Los atributos data-wf-edit, data-wf-type y data-wf-label en elementos existentes y nuevos para que siga siendo editable visualmente.
Devuelve ÚNICAMENTE JSON válido que cumpla el schema con "summary" (breve resumen de lo cambiado en español) y "html" (documento HTML5 completo actualizado).`;

  const parsed = await callOpenRouterJson<{ summary?: string; html?: string }>({
    systemInstruction,
    userPrompt: `Proyecto: ${body.projectName || "Sitio web"}${body.customDomain ? ` (${body.customDomain})` : ""}
Instrucción del usuario: ${instruction}${extraImagesNote}

HTML ACTUAL:
${compactHtml}`,
    maxTokens: 18000,
    schemaName: "refined_website",
    schema: {
      type: "object",
      additionalProperties: false,
      properties: {
        summary: { type: "string", description: "Resumen corto en español del cambio realizado" },
        html: { type: "string", description: "Documento HTML5 completo actualizado" },
      },
      required: ["summary", "html"],
    },
    onChunkProgress: (chars) => {
      const kb = (chars / 1024).toFixed(1);
      const pct = Math.min(92, 20 + Math.round((chars / Math.max(10000, compactHtml.length)) * 70));
      onProgress?.(`Aplicando cambios en tu diseño (${kb} KB)...`, pct);
    },
  });

  let updatedHtml = sanitizeGeneratedHtml(parsed.html || "");
  preservedDataUrls.forEach((dataUrl, idx) => {
    updatedHtml = updatedHtml.replaceAll(`__WF_PRESERVED_DATA_IMG_${idx}__`, dataUrl);
  });

  if (!updatedHtml || updatedHtml.length < 300) {
    throw new ApiError("El HTML actualizado no pudo validarse.", 502);
  }

  onProgress?.("Cambios aplicados.", 99);

  return {
    summary: parsed.summary || "Cambios aplicados con éxito.",
    html: updatedHtml,
  };
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: "6mb" }));

  app.get("/api/health", (_req: Request, res: Response) => {
    res.json({ ok: true, provider: "openrouter", model: MODEL_NAME });
  });

  app.get("/api/jobs/:id", (req: Request, res: Response) => {
    cleanupExpiredJobs();
    const job = aiJobs.get(String(req.params.id || ""));
    res.setHeader("Cache-Control", "no-store");
    if (!job) {
      res.status(404).json({ error: "La tarea expiró o no existe. Intenta generar nuevamente." });
      return;
    }
    res.json({
      id: job.id,
      status: job.status,
      step: job.step,
      progress: job.progress,
      elapsedMs: Date.now() - job.createdAt,
      result: job.status === "completed" ? job.result : undefined,
      error: job.status === "failed" ? job.error : undefined,
      statusCode: job.status === "failed" ? job.statusCode : undefined,
    });
  });

  app.post("/api/jobs/generate-site", (req: Request, res: Response) => {
    const body = (req.body || {}) as GenerateSiteBody;
    if (!String(body.about || "").trim() || !String(body.brandName || "").trim()) {
      res.status(400).json({
        error: "Faltan datos obligatorios: describe de qué trata tu sitio web e indica el nombre de tu marca.",
      });
      return;
    }
    const job = createAiJob("generate-site", "Preparando arquitectura y estilo con IA...");
    res.status(202).json({ jobId: job.id, status: job.status, step: job.step, progress: job.progress });

    void (async () => {
      try {
        const result = await executeGenerateSite(body, (step, progress) => updateAiJob(job, step, progress));
        job.result = result;
        job.status = "completed";
        job.step = "Sitio web listo.";
        job.progress = 100;
        job.updatedAt = Date.now();
      } catch (err) {
        const { status, message } = extractOpenRouterError(err);
        job.status = "failed";
        job.error = message;
        job.statusCode = status;
        job.updatedAt = Date.now();
      }
    })();
  });

  app.post("/api/jobs/generate-page", (req: Request, res: Response) => {
    const body = (req.body || {}) as GeneratePageBody;
    if (!String(body.referenceHtml || "").trim() || !String(body.newPageName || "").trim()) {
      res.status(400).json({
        error: "Debes indicar el nombre de la nueva página y tener una página base del sitio.",
      });
      return;
    }
    const existingPages = Array.isArray(body.existingPages) ? body.existingPages : [];
    if (existingPages.length >= MAX_SITE_PAGES) {
      res.status(400).json({
        error: `Se alcanzó el máximo permitido de ${MAX_SITE_PAGES} páginas distintas por sitio web.`,
      });
      return;
    }
    const job = createAiJob("generate-page", `Preparando página "${String(body.newPageName).trim()}"...`);
    res.status(202).json({ jobId: job.id, status: job.status, step: job.step, progress: job.progress });

    void (async () => {
      try {
        const result = await executeGeneratePage(body, (step, progress) => updateAiJob(job, step, progress));
        job.result = result;
        job.status = "completed";
        job.step = "Página lista.";
        job.progress = 100;
        job.updatedAt = Date.now();
      } catch (err) {
        const { status, message } = extractOpenRouterError(err);
        job.status = "failed";
        job.error = message;
        job.statusCode = status;
        job.updatedAt = Date.now();
      }
    })();
  });

  app.post("/api/jobs/refine-site", (req: Request, res: Response) => {
    const body = (req.body || {}) as RefineSiteBody;
    if (!String(body.currentHtml || "").trim() || !String(body.instruction || "").trim()) {
      res.status(400).json({
        error: "Debes proporcionar el HTML actual y la instrucción de cambio que deseas aplicar.",
      });
      return;
    }
    const job = createAiJob("refine-site", "Preparando edición visual con IA...");
    res.status(202).json({ jobId: job.id, status: job.status, step: job.step, progress: job.progress });

    void (async () => {
      try {
        const result = await executeRefineSite(body, (step, progress) => updateAiJob(job, step, progress));
        job.result = result;
        job.status = "completed";
        job.step = "Cambios listos.";
        job.progress = 100;
        job.updatedAt = Date.now();
      } catch (err) {
        const { status, message } = extractOpenRouterError(err);
        job.status = "failed";
        job.error = message;
        job.statusCode = status;
        job.updatedAt = Date.now();
      }
    })();
  });

  app.post("/api/generate-site", async (req: Request, res: Response) => {
    try {
      const result = await executeGenerateSite((req.body || {}) as GenerateSiteBody);
      res.json(result);
    } catch (err) {
      const { status, message } = extractOpenRouterError(err);
      res.status(status).json({ error: message });
    }
  });

  app.post("/api/generate-page", async (req: Request, res: Response) => {
    try {
      const result = await executeGeneratePage((req.body || {}) as GeneratePageBody);
      res.json(result);
    } catch (err) {
      const { status, message } = extractOpenRouterError(err);
      res.status(status).json({ error: message });
    }
  });

  app.post("/api/refine-site", async (req: Request, res: Response) => {
    try {
      const result = await executeRefineSite((req.body || {}) as RefineSiteBody);
      res.json(result);
    } catch (err) {
      const { status, message } = extractOpenRouterError(err);
      res.status(status).json({ error: message });
    }
  });

  const distDir = path.resolve(__dirname, "dist");
  const publicDir = path.resolve(__dirname, "public");
  const hasBuiltDist = fs.existsSync(path.join(distDir, "index.html"));
  const isDevLifecycle = process.env.npm_lifecycle_event === "dev";
  const shouldServeDist =
    hasBuiltDist &&
    (!isDevLifecycle || process.env.NODE_ENV === "production");

  const mountStaticProd = () => {
    if (fs.existsSync(distDir)) app.use(express.static(distDir));
    if (fs.existsSync(publicDir)) app.use(express.static(publicDir));
    app.get("/admin", (_req: Request, res: Response) => {
      res.sendFile(path.join(distDir, "admin.html"));
    });
    app.get("/health", (_req: Request, res: Response) => {
      res.json({ ok: true, provider: "openrouter", model: MODEL_NAME });
    });
    app.get(["/assets/*", "/src/assets/*", "/logo.png", "/favicon.ico", "/favicon.png", "/apple-touch-icon.png"], (_req: Request, res: Response) => {
      res.status(404).end();
    });
    app.get("*", (req: Request, res: Response, next: express.NextFunction) => {
      const ext = path.extname(req.path || "").toLowerCase();
      if (ext && ext !== ".html") {
        res.status(404).end();
        return;
      }
      next();
    });
    app.get("*", (_req: Request, res: Response) => {
      res.sendFile(path.join(distDir, "index.html"));
    });
  };

  if (shouldServeDist) {
    mountStaticProd();
  } else {
    try {
      const { createServer: createViteServer } = await import("vite");
      const vite = await createViteServer({
        server: { middlewareMode: true },
        appType: "mpa",
      });
      app.use(vite.middlewares);
    } catch (viteErr) {
      if (hasBuiltDist) {
        mountStaticProd();
      } else {
        console.error("Failed to initialize Vite middleware:", viteErr);
        app.get("*", (_req: Request, res: Response) => {
          res.status(500).send("Falta compilar el frontend (ejecuta npm run build).");
        });
      }
    }
  }

  app.use((err: unknown, _req: Request, res: Response, _next: express.NextFunction) => {
    console.error("Unhandled Express error:", err);
    if (!res.headersSent) {
      res.status(500).json({ error: err instanceof Error ? err.message : "Error interno del servidor." });
    }
  });

  const httpServer = app.listen(PORT, "0.0.0.0", () => {
    console.log(`WebFactory server listening on http://0.0.0.0:${PORT} (model: ${MODEL_NAME})`);
  });
  httpServer.requestTimeout = 0;
  httpServer.headersTimeout = 120000;
  httpServer.keepAliveTimeout = 65000;
}

startServer().catch((err) => {
  console.error("Failed to start server:", err);
  process.exit(1);
});
