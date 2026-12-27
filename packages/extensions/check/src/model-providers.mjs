// The providers whose model a connector could ask by itself (cinatra#7999).
//
// The rule in conformance-rules.mjs compares exactly: the name of a package
// with `libraries`, the name of a host with `hosts`; no pattern, no part of a
// name. A provider that is not here gets a row with its reason.

/** One row per provider: its libraries, the hosts of its API, and why the row stands here. */
export const MODEL_PROVIDERS = Object.freeze([
  {
    provider: "OpenAI",
    libraries: ["openai", "@openai/agents", "@ai-sdk/openai", "@langchain/openai"],
    hosts: ["api.openai.com", "eu.api.openai.com", "us.api.openai.com"],
    reason: "The OpenAI connector asks its models here; the two regional hosts serve the same API.",
  },
  {
    provider: "Anthropic",
    libraries: ["@anthropic-ai/sdk", "@anthropic-ai/bedrock-sdk", "@anthropic-ai/vertex-sdk", "@anthropic-ai/claude-agent-sdk", "@ai-sdk/anthropic", "@langchain/anthropic"],
    hosts: ["api.anthropic.com"],
    reason: "The Anthropic connector asks its models here.",
  },
  {
    provider: "Google",
    libraries: ["@google/genai", "@google/generative-ai", "@google-cloud/vertexai", "@ai-sdk/google", "@ai-sdk/google-vertex", "@langchain/google-genai", "@langchain/google-vertexai"],
    hosts: ["generativelanguage.googleapis.com", "aiplatform.googleapis.com"],
    reason: "The Gemini connector asks its models with the first library; the second host is Google Cloud's API for models.",
  },
  {
    provider: "Mistral",
    libraries: ["@mistralai/mistralai", "@ai-sdk/mistral", "@langchain/mistralai"],
    hosts: ["api.mistral.ai"],
    reason: "Sells its own models over this API.",
  },
  {
    provider: "Cohere",
    libraries: ["cohere-ai", "@ai-sdk/cohere", "@langchain/cohere"],
    hosts: ["api.cohere.com", "api.cohere.ai"],
    reason: "Sells its own models over this API, under two hosts.",
  },
  {
    provider: "Groq",
    libraries: ["groq-sdk", "@ai-sdk/groq", "@langchain/groq"],
    hosts: ["api.groq.com"],
    reason: "Runs open models over this API.",
  },
  {
    provider: "Together",
    libraries: ["together-ai", "@ai-sdk/togetherai"],
    hosts: ["api.together.xyz", "api.together.ai"],
    reason: "Runs open models over this API, under two hosts.",
  },
  {
    provider: "xAI",
    libraries: ["@ai-sdk/xai", "@langchain/xai"],
    hosts: ["api.x.ai"],
    reason: "Sells its own models over this API.",
  },
  {
    provider: "DeepSeek",
    libraries: ["@ai-sdk/deepseek", "@langchain/deepseek"],
    hosts: ["api.deepseek.com"],
    reason: "Sells its own models over this API.",
  },
  {
    provider: "Perplexity",
    libraries: ["@perplexity-ai/perplexity_ai", "@ai-sdk/perplexity"],
    hosts: ["api.perplexity.ai"],
    reason: "Sells its own models over this API.",
  },
  {
    provider: "Fireworks",
    libraries: ["@ai-sdk/fireworks"],
    hosts: ["api.fireworks.ai"],
    reason: "Runs open models over this API.",
  },
  {
    provider: "OpenRouter",
    libraries: ["@openrouter/sdk", "@openrouter/ai-sdk-provider"],
    hosts: ["openrouter.ai"],
    reason: "Passes a request on to the models of many providers; its API stands on this host.",
  },
  {
    provider: "Hugging Face",
    libraries: ["@huggingface/inference"],
    hosts: ["router.huggingface.co"],
    reason: "Runs open models over this API.",
  },
  {
    provider: "Replicate",
    libraries: ["replicate"],
    hosts: ["api.replicate.com"],
    reason: "Runs open models over this API.",
  },
  {
    provider: "Amazon Bedrock",
    libraries: ["@aws-sdk/client-bedrock-runtime", "@ai-sdk/amazon-bedrock", "@langchain/aws"],
    hosts: [],
    reason: "Runs the models of many providers. Its host carries a region, so no exact host stands here.",
  },
  {
    provider: "Azure OpenAI",
    libraries: ["@azure/openai", "@ai-sdk/azure"],
    hosts: [],
    reason: "Runs the OpenAI models. Its host carries the name of the customer, so no exact host stands here.",
  },
  {
    provider: "Ollama",
    libraries: ["ollama", "@langchain/ollama"],
    hosts: [],
    reason: "Runs a model on a machine of the customer, so its host is a setting.",
  },
  {
    provider: "any",
    libraries: ["ai", "@ai-sdk/openai-compatible", "langchain", "@langchain/core", "llamaindex"],
    hosts: [],
    reason: "Libraries that ask the model of any provider.",
  },
]);
