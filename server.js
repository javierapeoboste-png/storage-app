// server.ts
import "dotenv/config";
import express from "express";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
var __filename = fileURLToPath(import.meta.url);
var __dirname = path.dirname(__filename);
var PORT = Number(process.env.PORT || 3e3);
var OPENROUTER_API_URL = "https://openrouter.ai/api/v1/chat/completions";
var MODEL_NAME = (process.env.OPENROUTER_MODEL || "anthropic/claude-opus-5.5").trim();
var MAX_SITE_PAGES = 6;
var ApiError = class extends Error {
  constructor(message, statusCode = 500) {
    super(message);
    this.statusCode = statusCode;
  }
};
function getOpenRouterApiKey() {
  const apiKey = process.env.OPENROUTER_API_KEY?.trim();
  if (!apiKey) {
    throw new ApiError(
      "No se encontr\xF3 la clave API de OpenRouter (OPENROUTER_API_KEY) en el servidor. Config\xFArala en Settings > Secrets.",
      500
    );
  }
  return apiKey;
}
function extractOpenRouterError(err) {
  const raw = err instanceof Error ? err.message : String(err || "Error desconocido");
  const statusMatch = raw.match(/\b(400|401|402|403|404|429|500|502|503|504)\b/);
  const statusFromErr = err?.statusCode || err?.status || (statusMatch ? Number(statusMatch[1]) : 500);
  if (statusFromErr === 401 || statusFromErr === 403 || /invalid.*key|unauthorized|auth/i.test(raw)) {
    return {
      status: statusFromErr === 403 ? 403 : 401,
      message: "La clave API de OpenRouter fue rechazada. Verifica OPENROUTER_API_KEY en Settings > Secrets."
    };
  }
  if (statusFromErr === 402 || /insufficient.*credit|payment/i.test(raw)) {
    return {
      status: 402,
      message: "Tu cuenta de OpenRouter no tiene cr\xE9ditos suficientes para ejecutar este modelo. Revisa tu saldo en OpenRouter."
    };
  }
  if (statusFromErr === 429 || /rate.*limit|too many/i.test(raw)) {
    return {
      status: 429,
      message: "Se alcanz\xF3 temporalmente el l\xEDmite de solicitudes en OpenRouter. Intenta nuevamente en unos segundos."
    };
  }
  if (statusFromErr === 404 || /not found|no endpoints/i.test(raw)) {
    return {
      status: 404,
      message: `El modelo configurado (${MODEL_NAME}) no estuvo disponible en OpenRouter.`
    };
  }
  return {
    status: statusFromErr >= 400 && statusFromErr < 600 ? statusFromErr : 500,
    message: raw
  };
}
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
async function generateWithRetry(fn, maxAttempts = 3) {
  let lastError;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      const status = err?.statusCode;
      const msg = err instanceof Error ? err.message : String(err || "");
      const retryable = status === 429 || typeof status === "number" && status >= 500 || /\b(429|500|502|503|504)\b|fetch|network|timeout/i.test(msg);
      if (!retryable || attempt >= maxAttempts) break;
      await sleep(750 * Math.pow(2, attempt - 1));
    }
  }
  throw lastError;
}
function extractMessageText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((part) => {
      if (typeof part === "string") return part;
      if (part && typeof part === "object" && "text" in part) {
        return String(part.text || "");
      }
      return "";
    }).join("");
  }
  return "";
}
function parseModelJson(rawText) {
  let cleaned = String(rawText || "").trim();
  cleaned = cleaned.replace(/^```json\s*/i, "").replace(/^```\s*/i, "").replace(/```\s*$/i, "").trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    const firstBrace = cleaned.indexOf("{");
    const lastBrace = cleaned.lastIndexOf("}");
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      return JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
    }
    throw new Error("El modelo no devolvi\xF3 un JSON v\xE1lido.");
  }
}
async function callOpenRouterJson(params) {
  const apiKey = getOpenRouterApiKey();
  const referer = (process.env.APP_URL || "https://webfactory.local").trim();
  return generateWithRetry(async () => {
    const resp = await fetch(OPENROUTER_API_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        "HTTP-Referer": referer,
        "X-Title": "WebFactory Studio"
      },
      body: JSON.stringify({
        model: MODEL_NAME,
        max_tokens: params.maxTokens || 16e3,
        temperature: 0.7,
        messages: [
          { role: "system", content: params.systemInstruction },
          { role: "user", content: params.userPrompt }
        ],
        response_format: {
          type: "json_schema",
          json_schema: {
            name: params.schemaName,
            strict: true,
            schema: params.schema
          }
        }
      })
    });
    const payload = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      const errMsg = payload?.error?.message || `Error HTTP ${resp.status} de OpenRouter.`;
      throw new ApiError(errMsg, resp.status);
    }
    const rawContent = extractMessageText(payload?.choices?.[0]?.message?.content).trim();
    if (!rawContent) {
      throw new ApiError("OpenRouter devolvi\xF3 una respuesta vac\xEDa.", 502);
    }
    return parseModelJson(rawContent);
  });
}
var STYLE_DIRECTIONS = {
  auto: "Elige la mejor direcci\xF3n est\xE9tica acorde al rubro (editorial premium, moderna o tecnol\xF3gica), con alto contraste, jerarqu\xEDa tipogr\xE1fica clara y acabados refinados.",
  futuristic_3d: "Est\xE9tica futurista 3D premium con iluminaci\xF3n ambiental, glassmorphism, figuras SVG/CSS tridimensionales con profundidad, brillo sutil y animaciones fluidas.",
  tech_dark: "Est\xE9tica oscura tecnol\xF3gica de alto impacto (negro profundo, acentos ne\xF3n luminosos, ret\xEDculas sutiles, tarjetas transl\xFAcidas y visualizaci\xF3n moderna).",
  editorial_luxury: "Est\xE9tica editorial de lujo minimalista, amplio espacio en blanco, tipograf\xEDa serif/sans contrastada, marcos limpios y sensaci\xF3n de boutique internacional.",
  corporate_clean: "Est\xE9tica corporativa s\xF3lida y confiable, estructura B2B clara, m\xE9tricas destacadas, tarjetas con bordes definidos y alta legibilidad."
};
var RESPONSIVE_GUARD_STYLE = `<style id="wf-responsive-guard">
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
function ensureResponsiveHtml(html) {
  let out = html;
  if (!/<meta[^>]+name=["']viewport["']/i.test(out)) {
    const vp = '<meta name="viewport" content="width=device-width, initial-scale=1.0" />';
    if (/<head[^>]*>/i.test(out)) {
      out = out.replace(/<head([^>]*)>/i, `<head$1>
  ${vp}`);
    }
  }
  if (!out.includes('id="wf-responsive-guard"')) {
    if (/<\/head>/i.test(out)) {
      out = out.replace(/<\/head>/i, `${RESPONSIVE_GUARD_STYLE}
</head>`);
    } else {
      out = `${RESPONSIVE_GUARD_STYLE}
${out}`;
    }
  }
  return out;
}
function sanitizeGeneratedHtml(rawHtml) {
  const cleaned = String(rawHtml || "").replace(/^```html\s*/i, "").replace(/^```\s*/i, "").replace(/```\s*$/i, "").trim();
  if (!cleaned) return "";
  const full = /<html[\s>]/i.test(cleaned) ? cleaned : `<!doctype html>
<html lang="es">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"></head>
<body>
${cleaned}
</body>
</html>`;
  return ensureResponsiveHtml(full);
}
function slugifyServer(txt) {
  return String(txt || "pagina").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "pagina";
}
async function startServer() {
  const app = express();
  app.use(express.json({ limit: "6mb" }));
  app.get("/api/health", (_req, res) => {
    res.json({ ok: true, provider: "openrouter", model: MODEL_NAME });
  });
  app.post("/api/generate-site", async (req, res) => {
    try {
      const body = req.body || {};
      const brandName = String(body.brandName || "").trim();
      const about = String(body.about || "").trim();
      if (!about || !brandName) {
        res.status(400).json({
          error: "Faltan datos obligatorios: describe de qu\xE9 trata tu sitio web e indica el nombre de tu marca."
        });
        return;
      }
      const styleKey = String(body.stylePref || "auto");
      const styleDesc = STYLE_DIRECTIONS[styleKey] || STYLE_DIRECTIONS.auto;
      const accentColor = /^#[0-9a-f]{3,8}$/i.test(String(body.accentColor || "")) ? String(body.accentColor) : "#7041B8";
      const contactInfo = String(body.contactInfo || "").trim();
      const contactDigits = contactInfo.replace(/\D+/g, "");
      const sections = Array.isArray(body.sections) && body.sections.length ? body.sections.join(", ") : "Hero principal, Servicios o Productos, Sobre la marca, Galer\xEDa o Casos, Precios o Planes, Testimonios, Contacto/Reservas y Footer";
      const imageSlots = Array.isArray(body.imageSlots) ? body.imageSlots.slice(0, 12) : [];
      const siteMode = body.siteMode === "multipages" ? "multipages" : "landing";
      let normalizedPages = [];
      if (siteMode === "multipages" && Array.isArray(body.sitePages) && body.sitePages.length > 0) {
        const seen = /* @__PURE__ */ new Set();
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
      const imagePromptBlock = imageSlots.length ? `IM\xC1GENES SUBIDAS POR EL USUARIO (OBLIGATORIO INSERTARLAS EN <img> CON SU TOKEN EXACTO EN src):
${imageSlots.map(
        (s, i) => `- Token ${i + 1}: src="${s.token}" | Rol sugerido: ${s.role} | Descripci\xF3n/archivo: ${s.label}`
      ).join("\n")}
NO cambies ni alteres el texto literal {{USER_IMG_...}} en el atributo src de esos <img>.` : `El usuario no subi\xF3 fotos propias. No inventes URLs externas de bancos de im\xE1genes que puedan fallar; en su lugar dise\xF1a ilustraciones SVG geom\xE9tricas/3D inline con <svg> o composiciones visuales CSS de alta calidad, y deja elementos <svg data-wf-type="3d"> listos para editar.`;
      const commonRules = `REGLAS ESTRICTAS DE ARQUITECTURA Y EDICI\xD3N:
1. No uses plantillas gen\xE9ricas ni menciones "WebFactory" ni "AI generated" en el contenido visible.
2. Todo elemento editable clave DEBE tener atributos data-wf-edit="id_unico" + data-wf-type="..." + data-wf-label="Etiqueta clara en espa\xF1ol":
   - Textos/t\xEDtulos/p\xE1rrafos/badges: data-wf-type="text"
   - Enlaces y botones <a> (navbar links, CTAs, footer links): data-wf-type="link"
   - Im\xE1genes <img>: data-wf-type="image"
   - Precios visibles (ej. "$29.990", "$149/mes"): data-wf-type="price"
   - Figuras decorativas/3D inline <svg> o elementos visuales 3D: data-wf-type="3d" data-wf-scale="1" data-wf-glow="${accentColor}"
   - Botones/formularios de WhatsApp: data-wf-type="whatsapp"${contactDigits.length >= 8 ? ` data-wf-whatsapp="${contactDigits}"` : ""}
3. RESPONSIVE Y VISIBILIDAD INMEDIATA OBLIGATORIA:
   - Usa CSS moderno (Grid, Flexbox, clamp(), media queries @media (max-width: 900px) y @media (max-width: 600px)).
   - Incluye barra de navegaci\xF3n responsive con bot\xF3n hamburguesa funcional en m\xF3vil en <script>.
   - Evita cualquier desbordamiento horizontal (box-sizing: border-box; img { max-width: 100%; height: auto; }).
   - CR\xCDTICO: NUNCA dejes secciones, tarjetas o elementos con opacity: 0, visibility: hidden o display: none esperando scroll o IntersectionObserver (mant\xE9n opacity: 1 por defecto para que todo el sitio sea 100% visible al instante en cualquier pantalla o iframe). Todo el contenido debe venir directamente renderizado en el HTML.
4. INTERACTIVIDAD REAL:
   - En <script> incluye: toggle men\xFA m\xF3vil y formulario de contacto/reserva funcional que muestre confirmaci\xF3n visual en la p\xE1gina (sin usar window.alert) y, si hay WhatsApp configurado (${contactDigits || "opcional"}), abra/arme enlace https://wa.me/... usando el atributo data-wf-whatsapp actual del elemento. No escribas literalmente "</script>" dentro de strings JS.`;
      const baseSpecs = `1. MARCA / NOMBRE: ${brandName}
2. QU\xC9 ES EL NEGOCIO / PROP\xD3SITO: ${about}
3. TITULAR PRINCIPAL / LEMA: ${body.tagline || `Propuesta principal para ${brandName}`}
4. SERVICIOS O PRODUCTOS PRINCIPALES: ${body.servicesText || "Presentar oferta principal con beneficios claros y precios orientativos."}
5. OBJETIVO PRINCIPAL DE CONVERSI\xD3N: ${body.goal || "Contactar o reservar cita"}
6. DIRECCI\xD3N EST\xC9TICA: ${styleDesc}
7. COLOR ACENTO PRINCIPAL: ${accentColor}
8. CONTACTO / WHATSAPP / EMAIL: ${contactInfo || "Formulario web de contacto"}
9. UBICACI\xD3N / CIUDAD: ${body.location || "Atenci\xF3n online y presencial"}
10. DOMINIO ELEGIDO: ${body.selectedDomain || "Por definir"}
11. SECCIONES CLAVE A INCLUIR: ${sections}
12. IDIOMA DEL SITIO: ${body.language || "Espa\xF1ol"}
${body.extraNotes ? `13. NOTAS ADICIONALES: ${body.extraNotes}` : ""}

${imagePromptBlock}`;
      if (isMultiPage) {
        const navListing = normalizedPages.map((p, idx) => `${idx + 1}. ${p.name} -> archivo "${p.slug === "index" ? "index.html" : `${p.slug}.html`}"${idx === 0 ? " (P\xE1gina principal / Home)" : ""}`).join("\n");
        const systemInstruction2 = `Eres un director de dise\xF1o web senior y desarrollador frontend experto.
Tu misi\xF3n es crear desde cero un SITIO WEB COMPLETO MULTI-P\xC1GINA (${normalizedPages.length} p\xE1ginas distintas, m\xE1ximo ${MAX_SITE_PAGES}), visualmente cohesivo, completamente responsive y 100% editable elemento por elemento.

${commonRules}
5. ARQUITECTURA MULTI-P\xC1GINA COHERENTE:
   - Devuelve \xDANICAMENTE JSON v\xE1lido seg\xFAn el schema con "title", "description" y el arreglo "pages" con exactamente ${normalizedPages.length} p\xE1ginas.
   - Cada objeto en "pages" debe tener: "name", "slug", "isHome" (true solo en la primera) y "html" (documento HTML5 completo <!doctype html><html>...</html> sin markdown).
   - TODAS las p\xE1ginas deben compartir exactamente el mismo dise\xF1o visual (paleta, tipograf\xEDa, navbar superior y footer), cambiando \xFAnicamente el enlace activo y el contenido principal espec\xEDfico de cada p\xE1gina.
   - En el navbar y footer de TODAS las p\xE1ginas, enlaza entre s\xED usando rutas relativas exactas (<a href="index.html">Inicio</a>, <a href="servicios.html">Servicios</a>, etc.) para que funcionen al navegar y al exportar ZIP.
   - Cada p\xE1gina debe ser completa, rica en contenido propio de su tem\xE1tica y de ~12KB a 22KB bien estructurada.`;
        const userPrompt2 = `Crea un SITIO WEB COMPLETO de ${normalizedPages.length} p\xE1ginas distintas con las siguientes especificaciones:

${baseSpecs}

P\xC1GINAS OBLIGATORIAS QUE DEBES GENERAR (${normalizedPages.length} p\xE1ginas exactas):
${navListing}

Aseg\xFArate de que cada p\xE1gina tenga contenido \xFAnico y profundo acorde a su nombre (por ejemplo: Inicio como portada general, Servicios/Productos en detalle, Nosotros/Equipo, Portafolio/Casos, Precios/Planes, Contacto con formulario completo, etc.), compartiendo el mismo header de navegaci\xF3n conectado entre ellas.`;
        const parsed2 = await callOpenRouterJson({
          systemInstruction: systemInstruction2,
          userPrompt: userPrompt2,
          maxTokens: 32e3,
          schemaName: "generated_multipage_website",
          schema: {
            type: "object",
            additionalProperties: false,
            properties: {
              title: { type: "string", description: "T\xEDtulo general del sitio web" },
              description: { type: "string", description: "Resumen corto del sitio generado" },
              pages: {
                type: "array",
                items: {
                  type: "object",
                  additionalProperties: false,
                  properties: {
                    name: { type: "string" },
                    slug: { type: "string" },
                    isHome: { type: "boolean" },
                    html: { type: "string" }
                  },
                  required: ["name", "slug", "isHome", "html"]
                }
              }
            },
            required: ["title", "description", "pages"]
          }
        });
        const outPages = (parsed2.pages || []).slice(0, MAX_SITE_PAGES).map((pg, idx) => {
          const fallbackMeta = normalizedPages[idx] || { name: pg.name || `P\xE1gina ${idx + 1}`, slug: slugifyServer(pg.slug || pg.name || `pagina-${idx + 1}`) };
          const isHome = idx === 0;
          const slug = isHome ? "index" : slugifyServer(pg.slug || fallbackMeta.slug || fallbackMeta.name);
          const html2 = sanitizeGeneratedHtml(pg.html || "");
          return {
            name: String(pg.name || fallbackMeta.name).slice(0, 80),
            slug,
            isHome,
            html: html2
          };
        }).filter((p) => p.html.length >= 300);
        if (!outPages.length) {
          throw new Error("Las p\xE1ginas generadas no tuvieron contenido suficiente.");
        }
        res.json({
          title: parsed2.title || brandName,
          description: parsed2.description || about.slice(0, 180),
          html: outPages[0].html,
          pages: outPages
        });
        return;
      }
      const systemInstruction = `Eres un director de dise\xF1o web senior y desarrollador frontend experto.
Tu misi\xF3n es crear desde cero una LANDING PAGE \xFAnica, impactante, completamente responsive y 100% editable visualmente en un \xFAnico documento HTML5 (con <style> y <script> internos).

${commonRules}
5. Devuelve \xDANICAMENTE JSON v\xE1lido que cumpla exactamente el schema con las claves "title", "description" y "html" (documento HTML5 completo <!doctype html><html lang="...">...</html> sin markdown ni fences).
6. Tama\xF1o objetivo del HTML: entre 14KB y 34KB bien estructurado, rico visualmente y limpio.`;
      const userPrompt = `Crea una Landing Page completa y original con las siguientes especificaciones del cliente:

${baseSpecs}

Genera un dise\xF1o visualmente memorable, acorde a la marca, con todas las secciones solicitadas y todos los elementos etiquetados con data-wf-edit para su edici\xF3n visual inmediata.`;
      const parsed = await callOpenRouterJson({
        systemInstruction,
        userPrompt,
        maxTokens: 16e3,
        schemaName: "generated_website",
        schema: {
          type: "object",
          additionalProperties: false,
          properties: {
            title: { type: "string", description: "T\xEDtulo del documento HTML" },
            description: { type: "string", description: "Resumen corto del sitio generado" },
            html: {
              type: "string",
              description: "C\xF3digo completo HTML5 con <style>, <script> y atributos data-wf-edit"
            }
          },
          required: ["title", "description", "html"]
        }
      });
      const html = sanitizeGeneratedHtml(parsed.html || "");
      if (!html || html.length < 400) {
        throw new Error("El HTML generado no tiene contenido suficiente.");
      }
      res.json({
        title: parsed.title || brandName,
        description: parsed.description || about.slice(0, 180),
        html,
        pages: [{ name: "Inicio", slug: "index", isHome: true, html }]
      });
    } catch (err) {
      const { status, message } = extractOpenRouterError(err);
      res.status(status).json({ error: message });
    }
  });
  app.post("/api/generate-page", async (req, res) => {
    try {
      const body = req.body || {};
      const referenceHtml = String(body.referenceHtml || "").trim();
      const newPageName = String(body.newPageName || "").trim();
      if (!referenceHtml || !newPageName) {
        res.status(400).json({
          error: "Debes indicar el nombre de la nueva p\xE1gina y tener una p\xE1gina base del sitio."
        });
        return;
      }
      const existingPages = Array.isArray(body.existingPages) ? body.existingPages.slice(0, MAX_SITE_PAGES) : [];
      if (existingPages.length >= MAX_SITE_PAGES) {
        res.status(400).json({
          error: `Se alcanz\xF3 el m\xE1ximo permitido de ${MAX_SITE_PAGES} p\xE1ginas distintas por sitio web.`
        });
        return;
      }
      const newPageSlug = slugifyServer(body.newPageSlug || newPageName);
      const imageSlots = Array.isArray(body.imageSlots) ? body.imageSlots.slice(0, 10) : [];
      const extraImagesNote = imageSlots.length ? `
Puedes insertar estas im\xE1genes subidas usando su token exacto en src:
${imageSlots.map((s) => `- ${s.token} (${s.role}: ${s.label})`).join("\n")}` : "";
      const preservedDataUrls = [];
      const compactRefHtml = referenceHtml.replace(/data:image\/[a-zA-Z0-9+.-]+;base64,[A-Za-z0-9+/=]+/g, (match) => {
        const idx = preservedDataUrls.length;
        preservedDataUrls.push(match);
        return `__WF_PRESERVED_DATA_IMG_${idx}__`;
      });
      const navPagesList = [
        ...existingPages.map((p) => `- ${p.name}: ${p.slug === "index" ? "index.html" : `${p.slug}.html`}`),
        `- ${newPageName}: ${newPageSlug}.html (P\xC1GINA NUEVA ACTUAL)`
      ].join("\n");
      const systemInstruction = `Eres un director de dise\xF1o web senior experto.
Recibir\xE1s el HTML de referencia de un sitio web existente y deber\xE1s crear UNA NUEVA P\xC1GINA ("${newPageName}") a partir de ese mismo dise\xF1o.

REGLAS ESTRICTAS:
1. Mant\xE9n exactamente la misma identidad visual del HTML de referencia: variables CSS, paleta de colores, tipograf\xEDas, header/navbar, men\xFA m\xF3vil y footer.
2. En el navbar y footer incluye enlaces relativos coherentes entre todas las p\xE1ginas del sitio:
${navPagesList}
3. Crea contenido 100% nuevo, rico y espec\xEDfico para la p\xE1gina "${newPageName}" (${body.newPageDescription || "secciones completas acordes al nombre de la p\xE1gina"}), sin duplicar el cuerpo completo del inicio.
4. Conserva todos los atributos data-wf-edit, data-wf-type y data-wf-label en los elementos nuevos y existentes para que sea editable visualmente.
5. Mant\xE9n responsividad m\xF3vil/tablet/desktop y visibilidad inmediata (opacity: 1, nunca secciones ocultas esperando scroll).
6. Devuelve \xDANICAMENTE JSON v\xE1lido con "name", "slug" y "html" (documento HTML5 completo).`;
      const parsed = await callOpenRouterJson({
        systemInstruction,
        userPrompt: `Proyecto: ${body.projectName || "Sitio web"}${body.customDomain ? ` (${body.customDomain})` : ""}
Nueva p\xE1gina a crear: ${newPageName} (archivo: ${newPageSlug}.html)
Qu\xE9 debe incluir esta p\xE1gina: ${body.newPageDescription || `Contenido completo y profesional para la secci\xF3n ${newPageName} del sitio.`}${extraImagesNote}

HTML DE REFERENCIA (copia su estilo, CSS, navbar y footer):
${compactRefHtml.slice(0, 6e4)}`,
        maxTokens: 16e3,
        schemaName: "generated_subpage",
        schema: {
          type: "object",
          additionalProperties: false,
          properties: {
            name: { type: "string" },
            slug: { type: "string" },
            html: { type: "string" }
          },
          required: ["name", "slug", "html"]
        }
      });
      let html = sanitizeGeneratedHtml(parsed.html || "");
      preservedDataUrls.forEach((dataUrl, idx) => {
        html = html.replaceAll(`__WF_PRESERVED_DATA_IMG_${idx}__`, dataUrl);
      });
      if (!html || html.length < 350) {
        throw new Error("No se pudo generar el contenido completo de la nueva p\xE1gina.");
      }
      res.json({
        name: (parsed.name || newPageName).slice(0, 80),
        slug: newPageSlug,
        html
      });
    } catch (err) {
      const { status, message } = extractOpenRouterError(err);
      res.status(status).json({ error: message });
    }
  });
  app.post("/api/refine-site", async (req, res) => {
    try {
      const body = req.body || {};
      const currentHtml = String(body.currentHtml || "").trim();
      const instruction = String(body.instruction || "").trim();
      if (!currentHtml || !instruction) {
        res.status(400).json({
          error: "Debes proporcionar el HTML actual y la instrucci\xF3n de cambio que deseas aplicar."
        });
        return;
      }
      const imageSlots = Array.isArray(body.imageSlots) ? body.imageSlots.slice(0, 10) : [];
      const extraImagesNote = imageSlots.length ? `
Si agregas nuevas im\xE1genes, puedes usar estos marcadores exactos en src:
${imageSlots.map((s) => `- ${s.token} (${s.role}: ${s.label})`).join("\n")}` : "";
      const preservedDataUrls = [];
      const compactHtml = currentHtml.replace(/data:image\/[a-zA-Z0-9+.-]+;base64,[A-Za-z0-9+/=]+/g, (match) => {
        const idx = preservedDataUrls.length;
        preservedDataUrls.push(match);
        return `__WF_PRESERVED_DATA_IMG_${idx}__`;
      });
      const systemInstruction = `Eres un editor experto de dise\xF1o web HTML/CSS/JS.
Recibir\xE1s el c\xF3digo HTML actual de un sitio web y una instrucci\xF3n de cambio del usuario.
Aplica exactamente el cambio solicitado manteniendo intactos:
1. Todos los marcadores __WF_PRESERVED_DATA_IMG_n__ exactamente donde correspondan.
2. La responsividad m\xF3vil, tablet y escritorio y visibilidad inmediata (sin dejar secciones en opacity: 0 esperando scroll).
3. Los atributos data-wf-edit, data-wf-type y data-wf-label en elementos existentes y nuevos para que siga siendo editable visualmente.
Devuelve \xDANICAMENTE JSON v\xE1lido que cumpla el schema con "summary" (breve resumen de lo cambiado en espa\xF1ol) y "html" (documento HTML5 completo actualizado).`;
      const parsed = await callOpenRouterJson({
        systemInstruction,
        userPrompt: `Proyecto: ${body.projectName || "Sitio web"}${body.customDomain ? ` (${body.customDomain})` : ""}
Instrucci\xF3n del usuario: ${instruction}${extraImagesNote}

HTML ACTUAL:
${compactHtml}`,
        schemaName: "refined_website",
        schema: {
          type: "object",
          additionalProperties: false,
          properties: {
            summary: { type: "string", description: "Resumen corto en espa\xF1ol del cambio realizado" },
            html: { type: "string", description: "Documento HTML5 completo actualizado" }
          },
          required: ["summary", "html"]
        }
      });
      let updatedHtml = sanitizeGeneratedHtml(parsed.html || "");
      preservedDataUrls.forEach((dataUrl, idx) => {
        updatedHtml = updatedHtml.replaceAll(`__WF_PRESERVED_DATA_IMG_${idx}__`, dataUrl);
      });
      if (!updatedHtml || updatedHtml.length < 300) {
        throw new Error("El HTML actualizado no pudo validarse.");
      }
      res.json({
        summary: parsed.summary || "Cambios aplicados con \xE9xito.",
        html: updatedHtml
      });
    } catch (err) {
      const { status, message } = extractOpenRouterError(err);
      res.status(status).json({ error: message });
    }
  });
  const distDir = path.resolve(__dirname, "dist");
  const publicDir = path.resolve(__dirname, "public");
  const hasBuiltDist = fs.existsSync(path.join(distDir, "index.html"));
  const isDevLifecycle = process.env.npm_lifecycle_event === "dev";
  const shouldServeDist = hasBuiltDist && (!isDevLifecycle || process.env.NODE_ENV === "production");
  const mountStaticProd = () => {
    if (fs.existsSync(distDir)) app.use(express.static(distDir));
    if (fs.existsSync(publicDir)) app.use(express.static(publicDir));
    app.get("/admin", (_req, res) => {
      res.sendFile(path.join(distDir, "admin.html"));
    });
    app.get("/health", (_req, res) => {
      res.json({ ok: true, provider: "openrouter", model: MODEL_NAME });
    });
    app.get(["/assets/*", "/src/assets/*"], (_req, res) => {
      res.status(404).end();
    });
    app.get("*", (_req, res) => {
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
        appType: "mpa"
      });
      app.use(vite.middlewares);
    } catch (viteErr) {
      if (hasBuiltDist) {
        mountStaticProd();
      } else {
        console.error("Failed to initialize Vite middleware:", viteErr);
        app.get("*", (_req, res) => {
          res.status(500).send("Falta compilar el frontend (ejecuta npm run build).");
        });
      }
    }
  }
  app.use((err, _req, res, _next) => {
    console.error("Unhandled Express error:", err);
    if (!res.headersSent) {
      res.status(500).json({ error: err instanceof Error ? err.message : "Error interno del servidor." });
    }
  });
  app.listen(PORT, "0.0.0.0", () => {
    console.log(`WebFactory server listening on http://0.0.0.0:${PORT} (model: ${MODEL_NAME})`);
  });
}
startServer().catch((err) => {
  console.error("Failed to start server:", err);
  process.exit(1);
});
