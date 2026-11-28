import type { AIService, Message } from '../types.js';

export interface ProviderConfig {
  name: string;
  baseUrl: string;
  apiKeyEnvVar: string | string[]; // Supports single key or list of keys for rotation
  defaultModel: string;
}

export class OpenAICompatibleService implements AIService {
  name: string;
  private baseUrl: string;
  private apiKeys: string[];
  private currentKeyIndex = 0;
  private defaultModel: string;

  constructor(config: ProviderConfig) {
    this.name = config.name;
    this.baseUrl = config.baseUrl.replace(/\/$/, '');
    this.defaultModel = config.defaultModel;

    // Load key(s) from environment
    const envVars = Array.isArray(config.apiKeyEnvVar) ? config.apiKeyEnvVar : [config.apiKeyEnvVar];
    this.apiKeys = [];

    for (const envVar of envVars) {
      const val = process.env[envVar];
      if (val) {
        // Handle comma-separated keys inside a single env var
        const keys = val.split(',').map(k => k.trim()).filter(Boolean);
        this.apiKeys.push(...keys);
      }
    }
  }

  isAvailable(): boolean {
    return this.apiKeys.length > 0;
  }

  private getNextApiKey(): string {
    if (this.apiKeys.length === 0) return '';
    const key = this.apiKeys[this.currentKeyIndex % this.apiKeys.length];
    this.currentKeyIndex = (this.currentKeyIndex + 1) % this.apiKeys.length;
    return key ?? '';
  }

  async *chat(messages: Message[], modelOverride?: string): AsyncIterable<string> {
    const apiKey = this.getNextApiKey();
    if (!apiKey) {
      throw new Error(`[ShonnyProxy] ${this.name}: No API key configured`);
    }

    const targetModel = modelOverride || this.defaultModel;
    const url = `${this.baseUrl}/chat/completions`;

    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: targetModel,
        messages: messages,
        stream: true,
      }),
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`[ShonnyProxy] ${this.name} API HTTP ${response.status}: ${errorText}`);
    }

    if (!response.body) {
      throw new Error(`[ShonnyProxy] ${this.name}: Empty response body`);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed === 'data: [DONE]') continue;
        if (trimmed.startsWith('data: ')) {
          try {
            const jsonStr = trimmed.slice(6);
            const parsed = JSON.parse(jsonStr);
            const content = parsed.choices?.[0]?.delta?.content;
            if (content) {
              yield content;
            }
          } catch {
            // Skip invalid JSON lines gracefully
          }
        }
      }
    }
  }
}
