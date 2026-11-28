import { Elysia, t } from 'elysia';
import { swagger } from '@elysiajs/swagger';
import { cors } from '@elysiajs/cors';
import { timingSafeEqual } from 'node:crypto';
import { getRegisteredServices, FREE_PROVIDER_CONFIGS } from './catalog.js';
import type { AIService, Message } from './types.js';

let services: AIService[] = getRegisteredServices();
let currentServiceIndex = 0;

function reloadServices(): AIService[] {
  services = getRegisteredServices();
  return services;
}

// Un proveedor que falla (sin saldo, clave vencida, bloqueado, colgado) se salta un rato: sin esto, la rotación
// recorría todos los rotos antes de llegar al que sirve y la petición vencía por tiempo.
const COOLDOWN_MS = 5 * 60 * 1000; // fallas pasajeras: 429, 503, tiempo agotado
const LONG_COOLDOWN_MS = 6 * 60 * 60 * 1000; // fallas que no se arreglan solas: sin saldo, clave inválida, bloqueo, modelo retirado
const cooldownUntil = new Map<string, number>();

function markFailed(service: AIService, error?: unknown) {
  const permanent = /HTTP (401|402|403|404|410)\b/.test(String(error instanceof Error ? error.message : error));
  cooldownUntil.set(service.name, Date.now() + (permanent ? LONG_COOLDOWN_MS : COOLDOWN_MS));
}

function getNextService(): AIService {
  if (services.length === 0) {
    throw new Error('No AI providers configured in ShonnyProxy. Check environment variables.');
  }
  const now = Date.now();
  for (let i = 0; i < services.length; i++) {
    const service = services[currentServiceIndex % services.length]!;
    currentServiceIndex = (currentServiceIndex + 1) % services.length;
    if ((cooldownUntil.get(service.name) ?? 0) <= now) return service;
  }
  // Todos en pausa: se intenta igual en rotación antes que no responder.
  const service = services[currentServiceIndex % services.length]!;
  currentServiceIndex = (currentServiceIndex + 1) % services.length;
  return service;
}

// Token de acceso: si PROXY_API_KEY está definido, todo POST exige "Authorization: Bearer <token>".
// Sin esto, un proxy público dejaría a cualquiera gastar las claves de los proveedores.
function authorized(header: string | null): boolean {
  const key = process.env.PROXY_API_KEY;
  if (!key) return true; // uso local (Docker en localhost)
  const given = Buffer.from(header ?? '');
  const expected = Buffer.from(`Bearer ${key}`);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

// --- API compatible con Ollama (https://github.com/ollama/ollama/blob/main/docs/api.md) ---
// Se expone un único modelo lógico: el proveedor y el modelo reales son internos y no salen en las respuestas.
const OLLAMA_MODEL = 'shonny-proxy-unified:latest';
const OLLAMA_VERSION = '0.9.0';
const STARTED_AT = new Date().toISOString();
const ALL_FAILED = 'ShonnyProxy: todos los proveedores fallaron.';

// Rota proveedores hasta que uno responda. Si uno ya emitió texto y luego falla, no se reintenta con otro
// para no duplicar contenido en el stream del cliente.
async function chatWithFailover(messages: Message[], onChunk: (text: string) => void): Promise<void> {
  reloadServices();
  const maxAttempts = Math.max(services.length, 1);
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const service = getNextService();
    let emitted = false;
    try {
      for await (const chunk of service.chat(messages)) {
        emitted = true;
        onChunk(chunk);
      }
      return;
    } catch (error) {
      markFailed(service, error);
      console.error(`[ShonnyProxy] Ollama API: fallo en ${service.name} (intento ${attempt}/${maxAttempts}): ${error instanceof Error ? error.message : error}`);
      if (emitted) throw error;
    }
  }
  throw new Error(ALL_FAILED);
}

// Respuesta de /api/chat y /api/generate: streaming NDJSON o un solo objeto, con el formato de Ollama.
// `field` es 'message' (chat) o 'response' (generate). Los errores son genéricos: los de proveedor traen su nombre.
function ollamaReply(messages: Message[], model: string | undefined, stream: boolean, field: 'message' | 'response') {
  const name = model || OLLAMA_MODEL;
  const start = process.hrtime.bigint();
  const piece = (text: string) => field === 'message' ? { message: { role: 'assistant', content: text } } : { response: text };
  const final = (text: string) => ({
    model: name,
    created_at: new Date().toISOString(),
    ...piece(text),
    done: true,
    done_reason: 'stop',
    total_duration: Number(process.hrtime.bigint() - start),
    load_duration: 0,
    prompt_eval_count: 0,
    prompt_eval_duration: 0,
    eval_count: 0,
    eval_duration: 0
  });

  if (!stream) {
    return (async () => {
      let full = '';
      try {
        await chatWithFailover(messages, t => { full += t; });
      } catch {
        return new Response(JSON.stringify({ error: ALL_FAILED }), { status: 500, headers: { 'Content-Type': 'application/json' } });
      }
      return final(full);
    })();
  }

  const enc = new TextEncoder();
  return new Response(new ReadableStream({
    async start(controller) {
      const line = (obj: unknown) => controller.enqueue(enc.encode(JSON.stringify(obj) + '\n'));
      try {
        await chatWithFailover(messages, t => line({ model: name, created_at: new Date().toISOString(), ...piece(t), done: false }));
        line(final(''));
      } catch {
        line({ error: ALL_FAILED });
      }
      controller.close();
    }
  }), { headers: { 'Content-Type': 'application/x-ndjson' } });
}

const ollamaMessage = t.Object({
  role: t.Union([t.Literal('user'), t.Literal('assistant'), t.Literal('system')]),
  content: t.String()
});

export const app = new Elysia()
  .use(cors({
    origin: ['*'],
    methods: ['GET', 'POST', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization']
  }))
  .use(swagger({
    documentation: {
      info: {
        title: '🤖 ShonnyProxy API v2.0',
        version: '2.0.0',
        description: 'Proxy Inteligente de Alta Disponibilidad con Balanceo de Carga y Auto-Failover entre proveedores de IA.'
      },
      tags: [
        { name: 'ShonnyProxy', description: 'Endpoints unificados de IA (OpenAI / Anthropic Compatible)' }
      ]
    }
  }))
  .onBeforeHandle(({ request, set }) => {
    if (request.method !== 'POST' || authorized(request.headers.get('authorization'))) return;
    set.status = 401;
    return { error: { message: 'ShonnyProxy: token inválido o ausente.' } };
  })
  // Las herramientas que detectan Ollama esperan este texto exacto en GET /.
  .get('/', () => 'Ollama is running')
  .get('/api/version', () => ({ version: OLLAMA_VERSION }))
  .get('/api/tags', () => ({
    models: [{
      name: OLLAMA_MODEL,
      model: OLLAMA_MODEL,
      modified_at: STARTED_AT,
      size: 0,
      digest: '',
      details: { parent_model: '', format: '', family: 'shonny-proxy', families: ['shonny-proxy'], parameter_size: '', quantization_level: '' }
    }]
  }))
  // shortcut: `options` (temperature, etc.) se acepta pero no se reenvía; los servicios solo reciben mensajes. Pasarlo cuando AIService.chat acepte opciones.
  // parse 'json': los clientes de Ollama (y `curl -d`) suelen enviar JSON sin Content-Type: application/json.
  .post('/api/chat', ({ body }) => ollamaReply(body.messages, body.model, body.stream !== false, 'message'), {
    parse: 'json',
    body: t.Object({
      model: t.Optional(t.String()),
      messages: t.Array(ollamaMessage),
      stream: t.Optional(t.Boolean()),
      options: t.Optional(t.Record(t.String(), t.Any()))
    })
  })
  .post('/api/generate', ({ body }) => {
    // Sin prompt, Ollama solo "carga" el modelo; aquí no hay nada que cargar y no se gasta cuota de proveedores.
    if (!body.prompt) return { model: body.model || OLLAMA_MODEL, created_at: new Date().toISOString(), response: '', done: true, done_reason: 'load' };
    const messages: Message[] = [];
    if (body.system) messages.push({ role: 'system', content: body.system });
    messages.push({ role: 'user', content: body.prompt });
    return ollamaReply(messages, body.model, body.stream !== false, 'response');
  }, {
    parse: 'json',
    body: t.Object({
      model: t.Optional(t.String()),
      prompt: t.Optional(t.String()),
      system: t.Optional(t.String()),
      stream: t.Optional(t.Boolean()),
      options: t.Optional(t.Record(t.String(), t.Any()))
    })
  })
  .get('/health', () => {
    const active = reloadServices();
    return {
      status: active.length > 0 ? 'HEALTHY' : 'NO_PROVIDERS',
      timestamp: new Date().toISOString(),
      // Solo cuántos: qué proveedores hay detrás es información interna.
      active_providers_count: active.length,
      catalog_total: FREE_PROVIDER_CONFIGS.length
    };
  })
  .get('/v1/models', () => ({
    object: 'list',
    data: [{ id: 'shonny-proxy-unified', object: 'model', created: Math.floor(Date.parse(STARTED_AT) / 1000), owned_by: 'shonny-proxy' }]
  }))
  // OpenAI Compatible Endpoint: /v1/chat/completions
  .post('/v1/chat/completions', async ({ body }) => {
    reloadServices();
    const isStream = body.stream === true;

    if (!isStream) {
      let attempts = 0;
      const maxAttempts = Math.max(services.length, 1);
      let lastErrorText = "";

      while (attempts < maxAttempts) {
        const service = getNextService();
        try {
          let fullContent = "";
          for await (const chunk of service.chat(body.messages)) {
            fullContent += chunk;
          }
          return {
            id: 'chatcmpl-shonny-' + Date.now(),
            object: 'chat.completion',
            created: Math.floor(Date.now() / 1000),
            model: body.model || 'shonny-proxy-unified',
            choices: [
              {
                index: 0,
                message: {
                  role: 'assistant',
                  content: fullContent
                },
                finish_reason: 'stop'
              }
            ],
            usage: {
              prompt_tokens: 0,
              completion_tokens: 0,
              total_tokens: 0
            }
          };
        } catch (error) {
          markFailed(service, error);
          lastErrorText = error instanceof Error ? error.message : String(error);
          attempts++;
        }
      }

      console.error(`[ShonnyProxy] /v1/chat/completions: todos fallaron. Último error: ${lastErrorText}`);
      return {
        error: {
          message: ALL_FAILED
        }
      };
    }

    return new Response(new ReadableStream({
      async start(controller) {
        let attempts = 0;
        const maxAttempts = Math.max(services.length, 1);
        let success = false;
        let lastErrorText = "";

        while (attempts < maxAttempts && !success) {
          const service = getNextService();
          try {
            console.log(`[ShonnyProxy] Enrutando /v1/chat/completions a: ${service.name} (Intento ${attempts + 1}/${maxAttempts})`);

            for await (const chunk of service.chat(body.messages)) {
              const sseChunk = `data: ${JSON.stringify({
                id: 'chatcmpl-shonny-' + Date.now(),
                object: 'chat.completion.chunk',
                created: Math.floor(Date.now() / 1000),
                model: 'shonny-proxy-unified',
                choices: [{ index: 0, delta: { content: chunk }, finish_reason: null }]
              })}\n\n`;
              controller.enqueue(new TextEncoder().encode(sseChunk));
            }

            const doneChunk = `data: [DONE]\n\n`;
            controller.enqueue(new TextEncoder().encode(doneChunk));
            success = true;
          } catch (error) {
            markFailed(service, error);
            lastErrorText = error instanceof Error ? error.message : String(error);
            console.error(`[ShonnyProxy] Fallo en proveedor. Reintentando... Error: ${lastErrorText}`);
            attempts++;
          }
        }

        if (!success) {
          controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ error: { message: ALL_FAILED } })}\n\n`));
          controller.enqueue(new TextEncoder().encode(`data: [DONE]\n\n`));
        }

        controller.close();
      }
    }), {
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive'
      }
    });
  }, {
    body: t.Object({
      messages: t.Array(t.Object({
        role: t.Union([t.Literal('user'), t.Literal('assistant'), t.Literal('system')]),
        content: t.String()
      })),
      model: t.Optional(t.String()),
      stream: t.Optional(t.Boolean())
    })
  })
  // Simple Direct Chat Endpoint: /api/llm/chat
  .post('/api/llm/chat', async ({ body }) => {
    reloadServices();
    const messages: Message[] = [];
    if (body.systemPrompt) {
      messages.push({ role: 'system', content: body.systemPrompt });
    }
    if (body.messages && body.messages.length > 0) {
      messages.push(...body.messages);
    } else if (body.userPrompt) {
      messages.push({ role: 'user', content: body.userPrompt });
    }

    let attempts = 0;
    const maxAttempts = Math.max(services.length, 1);
    let lastErrorText = "";

    while (attempts < maxAttempts) {
      const service = getNextService();
      try {
        let fullContent = "";
        for await (const chunk of service.chat(messages)) {
          fullContent += chunk;
        }
        return {
          status: 'ok',
          content: fullContent
        };
      } catch (error) {
        markFailed(service, error);
        lastErrorText = error instanceof Error ? error.message : String(error);
        attempts++;
      }
    }

    console.error(`[ShonnyProxy] /api/llm/chat: todos fallaron. Último error: ${lastErrorText}`);
    return {
      status: 'error',
      content: ALL_FAILED
    };
  }, {
    body: t.Object({
      userPrompt: t.Optional(t.String()),
      systemPrompt: t.Optional(t.String()),
      messages: t.Optional(t.Array(t.Object({
        role: t.Union([t.Literal('user'), t.Literal('assistant'), t.Literal('system')]),
        content: t.String()
      }))),
      author: t.Optional(t.String()),
      description: t.Optional(t.String())
    })
  })
  // Multimodal AI Endpoint: /api/llm/multimodal (Images, Audio, Documents)
  .post('/api/llm/multimodal', async ({ body }) => {
    const { prompt, files, systemPrompt } = body;
    
    // Check if Gemini is available
    const gemini = services.find(s => s.name === 'Gemini');
    if (gemini && gemini.generateMultimodal) {
      try {
        const response = await gemini.generateMultimodal(prompt || 'Analiza el contenido multimedia adjunto', files, systemPrompt);
        return {
          status: 'ok',
          content: response
        };
      } catch (error: any) {
        console.error('Gemini multimodal failed:', error);
      }
    }

    // Fallback: Use standard chat if no direct vision service
    const fallbackPrompt = `${systemPrompt ? `[Instrucción del sistema: ${systemPrompt}]\n\n` : ''}${prompt}\n\n[Nota: Archivo multimedia recibido de tipo ${files.map(f => f.mimeType).join(', ')}]`;
    
    let attempts = 0;
    const maxAttempts = Math.max(services.length, 1);
    let lastErrorText = "";

    while (attempts < maxAttempts) {
      const service = getNextService();
      try {
        let fullContent = "";
        for await (const chunk of service.chat([{ role: 'user', content: fallbackPrompt }])) {
          fullContent += chunk;
        }
        return {
          status: 'ok',
          content: fullContent
        };
      } catch (error) {
        markFailed(service, error);
        lastErrorText = error instanceof Error ? error.message : String(error);
        attempts++;
      }
    }

    console.error(`[ShonnyProxy] /api/llm/multimodal: todos fallaron. Último error: ${lastErrorText}`);
    return {
      status: 'error',
      content: ALL_FAILED
    };
  }, {
    body: t.Object({
      prompt: t.String(),
      files: t.Array(t.Object({
        mimeType: t.String(),
        data: t.String() // base64 encoded
      })),
      systemPrompt: t.Optional(t.String())
    })
  })
  // Legacy /chat endpoint (SSE)
  .post('/chat', async ({ body }) => {
    reloadServices();
    return new Response(new ReadableStream({
      async start(controller) {
        let attempts = 0;
        const maxAttempts = Math.max(services.length, 1);
        let success = false;
        let lastErrorText = "";

        while (attempts < maxAttempts && !success) {
          const service = getNextService();
          try {
            console.log(`[ShonnyProxy] Enrutando /chat a: ${service.name}`);

            for await (const chunk of service.chat(body.messages)) {
              controller.enqueue(new TextEncoder().encode(chunk));
            }
            success = true;
          } catch (error) {
            markFailed(service, error);
            lastErrorText = error instanceof Error ? error.message : String(error);
            attempts++;
          }
        }

        if (!success) {
          console.error(`[ShonnyProxy] /chat: todos fallaron. Último error: ${lastErrorText}`);
          controller.enqueue(new TextEncoder().encode(`\n[${ALL_FAILED}]`));
        }

        controller.close();
      }
    }), {
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive'
      }
    });
  }, {
    body: t.Object({
      messages: t.Array(t.Object({
        role: t.Union([t.Literal('user'), t.Literal('assistant'), t.Literal('system')]),
        content: t.String()
      }))
    })
  });

const port = Number(process.env.PORT) || 3000;

// En Vercel la función es el export por defecto (al final); el servidor solo arranca en local o Docker.
if (!process.env.VERCEL) app.listen(port, () => {
  console.log(`🚀 ShonnyProxy v2.0 ejecutándose en http://localhost:${port}`);
  console.log(`📑 Documentación Swagger: http://localhost:${port}/swagger`);
  console.log(`📡 OpenAI Endpoint: http://localhost:${port}/v1/chat/completions`);
});

// Vercel detecta Elysia y usa este archivo como función: exige que la app sea el export por defecto.
export default app;
