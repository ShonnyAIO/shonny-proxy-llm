import { OpenAICompatibleService, type ProviderConfig } from './services/openai_compatible.js';
import { geminiService } from './services/gemini.js';
import type { AIService } from './types.js';

export const FREE_PROVIDER_CONFIGS: ProviderConfig[] = [
  {
    name: 'Groq (Free)',
    baseUrl: 'https://api.groq.com/openai/v1',
    apiKeyEnvVar: ['GROQ_API_KEY', 'GROQ_API_KEYS'],
    defaultModel: 'llama-3.3-70b-versatile'
  },
  {
    name: 'Cerebras (Free)',
    baseUrl: 'https://api.cerebras.ai/v1',
    apiKeyEnvVar: ['CEREBRAS_API_KEY', 'CEREBRAS_API_KEYS'],
    defaultModel: 'llama-3.3-70b'
  },
  {
    name: 'Sambanova (Free)',
    baseUrl: 'https://api.sambanova.ai/v1',
    apiKeyEnvVar: ['SAMBANOVA_API_KEY', 'SAMBANOVA_API_KEYS'],
    defaultModel: 'Meta-Llama-3.3-70B-Instruct'
  },
  {
    name: 'OpenRouter (Free Tier)',
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKeyEnvVar: ['OPENROUTER_API_KEY', 'OPENROUTER_API_KEYS'],
    defaultModel: 'google/gemma-4-26b-a4b-it:free'
  },
  {
    name: 'Together AI (Free)',
    baseUrl: 'https://api.together.xyz/v1',
    apiKeyEnvVar: ['TOGETHER_API_KEY', 'TOGETHER_API_KEYS'],
    defaultModel: 'meta-llama/Llama-3.3-70B-Instruct-Turbo'
  },
  {
    name: 'Mistral AI (Free)',
    baseUrl: 'https://api.mistral.ai/v1',
    apiKeyEnvVar: ['MISTRAL_API_KEY', 'MISTRAL_API_KEYS'],
    defaultModel: 'mistral-small-latest'
  },
  {
    name: 'DeepSeek Direct',
    baseUrl: 'https://api.deepseek.com/v1',
    apiKeyEnvVar: ['DEEPSEEK_API_KEY', 'DEEPSEEK_API_KEYS'],
    defaultModel: 'deepseek-chat'
  },
  {
    name: 'HuggingFace Router',
    baseUrl: 'https://api-inference.huggingface.co/v1',
    apiKeyEnvVar: ['HUGGINGFACE_API_KEY', 'HUGGINGFACE_API_KEYS'],
    defaultModel: 'Qwen/Qwen2.5-72B-Instruct'
  },
  {
    name: 'NVIDIA NIM (Free 1000 Credits)',
    baseUrl: 'https://integrate.api.nvidia.com/v1',
    apiKeyEnvVar: ['NVIDIA_API_KEY', 'NVIDIA_API_KEYS'],
    defaultModel: 'meta/llama-3.3-70b-instruct'
  }
];

export function getRegisteredServices(): AIService[] {
  const services: AIService[] = [];

  // Register Gemini if key exists
  if (geminiService.isAvailable && geminiService.isAvailable()) {
    services.push(geminiService);
  }

  // Register all available OpenAI-compatible free providers
  for (const config of FREE_PROVIDER_CONFIGS) {
    const service = new OpenAICompatibleService(config);
    if (service.isAvailable()) {
      services.push(service);
    }
  }

  return services;
}
