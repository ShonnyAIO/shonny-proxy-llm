export type ChatRole = 'user' | 'assistant' | 'system';

export interface ChatMessage {
  role: ChatRole;
  content: string;
}

// Alias que usan index.ts y los servicios.
export type Message = ChatMessage;

export interface AIService {
  name: string;
  isAvailable?: () => boolean;
  // Devuelve un generador asíncrono para emitir los fragmentos del texto en tiempo real
  chat: (messages: ChatMessage[]) => AsyncGenerator<string, void, unknown> | AsyncIterable<string>;
  generateMultimodal?: (prompt: string, mediaParts: Array<{ mimeType: string; data: string }>, systemInstruction?: string) => Promise<string>;
}
