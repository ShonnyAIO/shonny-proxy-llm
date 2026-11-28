# 🤖 Multi-Provider AI Proxy

Version 1.0.4

Este repositorio contiene la arquitectura y las instrucciones para un servidor Proxy que balancea peticiones entre múltiples proveedores de IA (LLMs). Unifica respuestas bajo un solo endpoint, maximiza el uso de capas gratuitas y evita bloqueos por límite de peticiones.

**Implementado con Bun, Elysia, TypeScript y Swagger.**

---

## 🏗️ Arquitectura del Sistema

El sistema actúa como un intermediario (Proxy) que decide a qué proveedor de IA llamar mediante un algoritmo de balanceo **Round-Robin**.

### Características clave:
1. **Contrato Único (Interfaz)**: Todos los proveedores cumplen con la misma interfaz.
2. **Respuestas en Streaming (SSE)**: El servidor devuelve fragmentos de texto en tiempo real.
3. **Swagger UI**: Documentación interactiva integrada.
4. **CORS Configurable**: Listo para ser consumido desde cualquier dominio.

---

## 🚀 Instalación y Desarrollo

1. **Instalar dependencias**:
   ```bash
   bun install
   ```

2. **Configurar Variables de Entorno**:
   Crea un archivo `.env` o configura en tu entorno:
   ```env
   OPENAI_API_KEY="sk-..."
   DEEPSEEK_API_KEY="sk-..."
   GEMINI_API_KEY="AIza..."
   HUGGINGFACE_API_KEY="hf_..."
   GROQ_API_KEY="gsk_..."
   CEREBRAS_API_KEY="csk_..."
   ```

3. **Ejecutar en modo desarrollo**:
   ```bash
   bun dev
   ```

4. **Acceder a la documentación**:
   Abre [http://localhost:3000/swagger](http://localhost:3000/swagger) para ver y probar los endpoints.

---

## 🛠️ Estructura del Proyecto

- `src/index.ts`: Servidor principal y configuración de rutas (Elysia).
- `src/types.ts`: Definición de interfaces comunes.
- `src/services/`: Implementaciones de cada proveedor de IA.
  - `chatgpt.ts`
  - `deepseek.ts`
  - `gemini.ts`
  - `huggingface.ts`
  - `groq.ts`
  - `cerebras.ts`

---

## 📦 Despliegue en Vercel

Consulta la guía detallada en [DEPLOYMENT.md](./DEPLOYMENT.md).

---

## 📝 Ejemplo de Uso

### Endpoint POST `/chat`

**Cuerpo (JSON):**
```json
{
  "messages": [
    { "role": "user", "content": "Hola, ¿cómo estás?" }
  ]
}
```

**Respuesta:** Streaming de texto (Server-Sent Events).

---

## 🔒 Los proveedores son internos

Ninguna respuesta dice qué proveedor o modelo real atendió la petición. `/health` da el estado y cuántos proveedores hay activos, `/v1/models` y `/api/tags` exponen solo el modelo lógico `shonny-proxy-unified`, y los errores son genéricos. El detalle (qué proveedor falló y por qué) queda en el log del contenedor (`docker logs shonny-proxy`).

---

## 🦙 API compatible con Ollama

El proxy también habla el [protocolo de Ollama](https://github.com/ollama/ollama/blob/main/docs/api.md). Cualquier herramienta que se conecta a Ollama (Open WebUI, Continue, LangChain `ChatOllama`, el SDK `ollama`…) puede apuntar a `http://localhost:3000` en lugar de `http://localhost:11434`. La API OpenAI (`/v1/chat/completions`) no cambia.

| Endpoint | Qué hace |
|---|---|
| `GET /` | Responde `Ollama is running` (así detectan las herramientas a Ollama). |
| `GET /api/version` | `{"version": "..."}` |
| `GET /api/tags` | Un único modelo lógico: `shonny-proxy-unified:latest`. |
| `POST /api/chat` | `{model, messages, stream, options}` → formato de Ollama. |
| `POST /api/generate` | `{model, prompt, system, stream}` → formato de Ollama. |

Principios:

- **Misma rotación y autenticación.** Por dentro usa la misma rotación con failover y la misma pausa de proveedores caídos que `/v1/chat/completions`. Si `PROXY_API_KEY` está definido, los `POST` exigen `Authorization: Bearer <token>`.
- **El proveedor real es interno.** Las respuestas solo muestran el modelo lógico o el `model` que pidió el cliente; nunca qué proveedor o modelo respondió. Los errores son genéricos y el detalle queda en el log del contenedor.
- **`stream` es `true` por defecto**, como en Ollama: llegan líneas NDJSON (`application/x-ndjson`) con `done: false` y una línea final con `done: true` y `done_reason`. Con `"stream": false` llega un solo objeto.
- **El cuerpo se lee como JSON aunque no traiga `Content-Type`**, porque los clientes de Ollama y `curl -d` no lo envían.
- **Se acepta pero se ignora:** `options` (temperature, etc.), `images`, `tools`, `format` y `keep_alive`. Los contadores de tokens van en `0`.
- `/api/generate` sin `prompt` responde de inmediato con `done_reason: "load"` (así carga un modelo Ollama), sin gastar cuota.
- No hay `/api/embed` porque el proxy no tiene embeddings.

```bash
curl http://localhost:3000/api/chat -d '{"model":"shonny-proxy-unified","messages":[{"role":"user","content":"Hola"}],"stream":false}'
```

Pruebas (con proveedores simulados): `bun test`.
