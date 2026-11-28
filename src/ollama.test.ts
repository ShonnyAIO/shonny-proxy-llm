import { describe, test, expect, mock, beforeEach } from 'bun:test';
import type { AIService } from './types.js';

// Proveedores simulados: la app los toma de getRegisteredServices() en cada petición.
let providers: AIService[] = [];
mock.module('./catalog.js', () => ({ getRegisteredServices: () => providers, FREE_PROVIDER_CONFIGS: [] }));
process.env.VERCEL = '1'; // no abrir el puerto al importar
delete process.env.PROXY_API_KEY;
const { app } = await import('./index.js');

let n = 0;
const ok = (...chunks: string[]): AIService => ({
  name: `SecretProvider-${++n}`,
  async *chat() { for (const c of chunks) yield c; }
});
const broken = (): AIService => ({
  name: `SecretProvider-${++n}`,
  async *chat() { throw new Error(`[ShonnyProxy] SecretProvider-${n} API HTTP 429: rate limited`); }
});

// Las pruebas leen JSON de forma libre: `any` evita afirmar el tipo en cada línea.
type Res = Omit<Response, 'json'> & { json(): Promise<any> };
const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  app.handle(new Request(`http://localhost${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) })) as Promise<Res>;
const get = (path: string) => app.handle(new Request(`http://localhost${path}`)) as Promise<Res>;
const ndjson = async (r: Res) => (await r.text()).trim().split('\n').map(l => JSON.parse(l));

beforeEach(() => { delete process.env.PROXY_API_KEY; });

describe('detección de Ollama', () => {
  test('GET / responde "Ollama is running"', async () => {
    expect(await (await get('/')).text()).toBe('Ollama is running');
  });
  test('GET /api/version', async () => {
    expect((await (await get('/api/version')).json()).version).toMatch(/^\d+\.\d+\.\d+$/);
  });
  test('GET /api/tags expone solo el modelo lógico', async () => {
    providers = [ok('x')];
    const body = await (await get('/api/tags')).json();
    expect(body.models).toHaveLength(1);
    expect(body.models[0]).toMatchObject({ name: 'shonny-proxy-unified:latest', model: 'shonny-proxy-unified:latest' });
    expect(body.models[0].details).toBeDefined();
    expect(JSON.stringify(body)).not.toContain('SecretProvider');
  });
});

describe('POST /api/chat', () => {
  const req = { model: 'shonny-proxy-unified', messages: [{ role: 'user', content: 'hola' }] };

  test('stream por defecto: NDJSON con línea final done:true', async () => {
    providers = [ok('Ho', 'la')];
    const r = await post('/api/chat', req);
    expect(r.headers.get('content-type')).toContain('application/x-ndjson');
    const lines = await ndjson(r);
    expect(lines.slice(0, -1).map(l => l.message.content).join('')).toBe('Hola');
    expect(lines.slice(0, -1).every(l => l.done === false && l.message.role === 'assistant')).toBe(true);
    expect(lines.at(-1)).toMatchObject({ done: true, done_reason: 'stop', message: { role: 'assistant', content: '' } });
    expect(typeof lines.at(-1).total_duration).toBe('number');
  });

  test('stream:false devuelve un solo objeto y no expone el proveedor', async () => {
    providers = [ok('Hola ', 'mundo')];
    const r = await post('/api/chat', { ...req, stream: false, options: { temperature: 0.2 } });
    const body = await r.json();
    expect(body).toMatchObject({ model: 'shonny-proxy-unified', done: true, message: { role: 'assistant', content: 'Hola mundo' } });
    expect(JSON.stringify(body)).not.toContain('SecretProvider');
  });

  test('acepta JSON sin Content-Type (como `curl -d` y los clientes de Ollama)', async () => {
    providers = [ok('sí')];
    const r: Res = await app.handle(new Request('http://localhost/api/chat', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: JSON.stringify({ ...req, stream: false }) }));
    expect((await r.json()).message.content).toBe('sí');
  });

  test('rota al siguiente proveedor si uno falla', async () => {
    providers = [broken(), ok('respaldo')];
    const body = await (await post('/api/chat', { ...req, stream: false })).json();
    expect(body.message.content).toBe('respaldo');
  });

  test('todos fallan: error genérico sin nombre de proveedor', async () => {
    providers = [broken(), broken()];
    const r = await post('/api/chat', { ...req, stream: false });
    expect(r.status).toBe(500);
    const text = await r.text();
    expect(JSON.parse(text).error).toBeString();
    expect(text).not.toContain('SecretProvider');
    const lines = await ndjson(await post('/api/chat', req));
    expect(lines.at(-1).error).toBeString();
    expect(JSON.stringify(lines)).not.toContain('SecretProvider');
  });

  test('exige Bearer cuando PROXY_API_KEY está definido', async () => {
    providers = [ok('x')];
    process.env.PROXY_API_KEY = 'k';
    expect((await post('/api/chat', { ...req, stream: false })).status).toBe(401);
    expect((await post('/api/chat', { ...req, stream: false }, { Authorization: 'Bearer k' })).status).toBe(200);
  });
});

describe('POST /api/generate', () => {
  test('stream:false con system y prompt', async () => {
    let seen: unknown;
    providers = [{ name: 'SecretProvider-g', async *chat(m) { seen = m; yield 'azul'; } }];
    const body = await (await post('/api/generate', { model: 'm', prompt: '¿color del cielo?', system: 'breve', stream: false })).json();
    expect(seen).toEqual([{ role: 'system', content: 'breve' }, { role: 'user', content: '¿color del cielo?' }]);
    expect(body).toMatchObject({ model: 'm', response: 'azul', done: true, done_reason: 'stop' });
  });

  test('stream por defecto: NDJSON con response y final done:true', async () => {
    providers = [ok('a', 'b')];
    const lines = await ndjson(await post('/api/generate', { model: 'm', prompt: 'hi' }));
    expect(lines.slice(0, -1).map(l => l.response).join('')).toBe('ab');
    expect(lines.at(-1)).toMatchObject({ response: '', done: true });
  });

  test('sin prompt solo "carga" el modelo y no llama a proveedores', async () => {
    providers = [broken()];
    const body = await (await post('/api/generate', { model: 'm' })).json();
    expect(body).toMatchObject({ done: true, done_reason: 'load', response: '' });
  });
});

describe('API OpenAI y endpoints propios', () => {
  const msgs = { messages: [{ role: 'user', content: 'x' }] };
  const hidden = (text: string) => expect(text).not.toContain('SecretProvider');

  test('POST /v1/chat/completions responde sin campo provider', async () => {
    providers = [ok('hola')];
    const body = await (await post('/v1/chat/completions', msgs)).json();
    expect(body.object).toBe('chat.completion');
    expect(body.choices[0].message.content).toBe('hola');
    expect(body).not.toHaveProperty('provider');
    hidden(JSON.stringify(body));
  });
  test('POST /v1/chat/completions: errores genéricos (con y sin stream)', async () => {
    providers = [broken()];
    const body = await (await post('/v1/chat/completions', msgs)).json();
    expect(body.error.message).toBeString();
    hidden(JSON.stringify(body));
    providers = [broken()];
    hidden(await (await post('/v1/chat/completions', { ...msgs, stream: true })).text());
  });
  test('GET /health da el estado y el conteo, no los nombres', async () => {
    providers = [ok('x'), ok('y')];
    const body = await (await get('/health')).json();
    expect(body).toMatchObject({ status: 'HEALTHY', active_providers_count: 2 });
    expect(body).not.toHaveProperty('active_providers');
    hidden(JSON.stringify(body));
  });
  test('GET /v1/models expone solo el modelo lógico', async () => {
    providers = [ok('x'), ok('y')];
    const body = await (await get('/v1/models')).json();
    expect(body.data.map((m: { id: string }) => m.id)).toEqual(['shonny-proxy-unified']);
  });
  test('POST /api/llm/chat y /chat no exponen proveedores', async () => {
    providers = [ok('hola')];
    const body = await (await post('/api/llm/chat', { userPrompt: 'x' })).json();
    expect(body).toEqual({ status: 'ok', content: 'hola' });
    providers = [broken()];
    hidden(await (await post('/api/llm/chat', { userPrompt: 'x' })).text());
    providers = [broken()];
    hidden(await (await post('/chat', msgs)).text());
  });
});
