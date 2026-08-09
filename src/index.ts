import { Elysia, t } from 'elysia';
import { swagger } from '@elysiajs/swagger';
import { cors } from '@elysiajs/cors';
import { getRegisteredServices, FREE_PROVIDER_CONFIGS } from './catalog.js';
import type { AIService, Message } from './types.js';

let services: AIService[] = getRegisteredServices();
let currentServiceIndex = 0;

function reloadServices(): AIService[] {
  services = getRegisteredServices();
  return services;
}

function getNextService(): AIService {
  if (services.length === 0) {
    throw new Error('No AI providers configured in ShonnyProxy. Check environment variables.');
  }
  const service = services[currentServiceIndex % services.length];
  currentServiceIndex = (currentServiceIndex + 1) % services.length;
  return service!;
}

const app = new Elysia()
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
        description: 'Proxy Inteligente de Alta Disponibilidad con Balanceo de Carga y Auto-Failover para Proveedores de IA Gratuitos (Groq, Cerebras, Sambanova, OpenRouter, Gemini, DeepSeek, Together, HuggingFace).'
      },
      tags: [
        { name: 'ShonnyProxy', description: 'Endpoints unificados de IA (OpenAI / Anthropic Compatible)' }
      ]
    }
  }))
  .get('/', () => ({
    status: 'ok',
    proxy: 'ShonnyProxy v2.0',
    active_providers_count: reloadServices().length,
    active_providers: services.map(s => s.name)
  }))
  .get('/health', () => {
    const active = reloadServices();
    return {
      status: active.length > 0 ? 'HEALTHY' : 'NO_PROVIDERS',
      timestamp: new Date().toISOString(),
      active_providers: active.map(s => s.name),
      catalog_total: FREE_PROVIDER_CONFIGS.length
    };
  })
  .get('/v1/models', () => {
    const active = reloadServices();
    return {
      object: 'list',
      data: active.map(s => ({
        id: s.name.toLowerCase().replace(/\s+/g, '-'),
        object: 'model',
        created: Date.now(),
        owned_by: 'shonny-proxy'
      }))
    };
  })
  // OpenAI Compatible Endpoint: /v1/chat/completions
  .post('/v1/chat/completions', async ({ body }) => {
    reloadServices();
    return new Response(new ReadableStream({
      async start(controller) {
        let attempts = 0;
        const maxAttempts = Math.max(services.length, 1);
        let success = false;
        let lastErrorText = "";

        while (attempts < maxAttempts && !success) {
          try {
            const service = getNextService();
            console.log(`[ShonnyProxy] Enrutando /v1/chat/completions a: ${service.name} (Intento ${attempts + 1}/${maxAttempts})`);

            let startedStreaming = false;
            for await (const chunk of service.chat(body.messages)) {
              startedStreaming = true;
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
            lastErrorText = error instanceof Error ? error.message : String(error);
            console.error(`[ShonnyProxy] Fallo en proveedor. Reintentando... Error: ${lastErrorText}`);
            attempts++;
          }
        }

        if (!success) {
          controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ error: { message: `ShonnyProxy: All providers failed. ${lastErrorText}` } })}\n\n`));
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
          try {
            const service = getNextService();
            console.log(`[ShonnyProxy] Enrutando /chat a: ${service.name}`);

            for await (const chunk of service.chat(body.messages)) {
              controller.enqueue(new TextEncoder().encode(chunk));
            }
            success = true;
          } catch (error) {
            lastErrorText = error instanceof Error ? error.message : String(error);
            attempts++;
          }
        }

        if (!success) {
          controller.enqueue(new TextEncoder().encode(`\n[ShonnyProxy Error: Todos los proveedores fallaron. Error: ${lastErrorText}]`));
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

app.listen(port, () => {
  console.log(`🚀 ShonnyProxy v2.0 ejecutándose en http://localhost:${port}`);
  console.log(`📑 Documentación Swagger: http://localhost:${port}/swagger`);
  console.log(`📡 OpenAI Endpoint: http://localhost:${port}/v1/chat/completions`);
});
