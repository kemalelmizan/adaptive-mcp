/**
 * Optional live-model mode.
 *
 * The deterministic harness answers "is the information available, and what does it
 * cost". This asks a real model the same questions with the same contexts, which is
 * the only way to see whether a strategy's advantage survives contact with a model.
 *
 * It is deliberately **not** part of the default run: it needs a server, it is not
 * deterministic, and the gates must stay offline. Point it at any OpenAI-compatible endpoint:
 *
 *   pnpm --filter @adaptivemcp/context-bench bench -- --model http://127.0.0.1:8080/v1
 */

import { textIncludesAnswer } from "./bench.js";

export interface ModelOptions {
  baseURL: string;
  model: string;
  temperature?: number;
  timeoutMs?: number;
  /**
   * Extra chat-template knobs. Qwen3 hybrid-reasoning servers need
   * `{ enable_thinking: false }` or they spend the whole budget on
   * `reasoning_content` and return empty content — a 0/10 table that measures the
   * model's template, not the strategy.
   */
  chatTemplateKwargs?: Record<string, unknown>;
  /**
   * Ask for the value and nothing else. The default instruction already says "no
   * explanation"; `strict` also forbids quoting a list item or a line, which is the
   * exact failure the 8B showed.
   */
  strict?: boolean;
  /**
   * Bearer token for servers that require one (llama.cpp's `--api-key`, a hosted
   * OpenAI-compatible endpoint). Never logged.
   */
  apiKey?: string;
}

const INSTRUCTION =
  "Answer from the context only. If the context does not contain the answer, " +
  'reply exactly "unknown". Reply with the answer only, no explanation.';

/**
 * The answer constraint under test.
 *
 * The default already says "no explanation", and the 8B still replied with the
 * document's own headline. This names the two shapes it actually produced — a list
 * item and a copied line — and forbids them, which is cheaper than a schema and needs
 * no server support.
 */
const STRICT_INSTRUCTION =
  "Answer from the context only. Reply with only the exact value taken from the " +
  "context — a number, a short phrase, or a URL. Never reply with a list item, never " +
  'start a line with "-", and never copy a document title or summary. If the context ' +
  'does not contain the answer, reply exactly "unknown".';

export interface ModelAnswer {
  text: string;
  /** Wall-clock time for the call. */
  durationMs: number;
}

/** Ask once. Temperature 0 so a rerun is as comparable as the server allows. */
export async function askModel(
  options: ModelOptions,
  context: string,
  question: string,
): Promise<ModelAnswer> {
  const started = Date.now();
  const response = await fetch(`${options.baseURL.replace(/\/+$/, "")}/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(options.apiKey ? { authorization: `Bearer ${options.apiKey}` } : {}),
    },
    body: JSON.stringify({
      model: options.model,
      temperature: options.temperature ?? 0,
      max_tokens: 120,
      ...(options.chatTemplateKwargs ? { chat_template_kwargs: options.chatTemplateKwargs } : {}),
      messages: [
        {
          role: "system",
          content: options.strict ? STRICT_INSTRUCTION : INSTRUCTION,
        },
        { role: "user", content: `Context:\n${context}\n\nQuestion: ${question}` },
      ],
    }),
    signal: AbortSignal.timeout(options.timeoutMs ?? 120_000),
  });
  if (!response.ok) {
    throw new Error(`model answered ${response.status}: ${await response.text()}`);
  }
  const body = (await response.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  return {
    text: body.choices?.[0]?.message?.content?.trim() ?? "",
    durationMs: Date.now() - started,
  };
}

const NUMBER_WORDS: Record<string, string> = {
  one: "1",
  two: "2",
  three: "3",
  four: "4",
  five: "5",
  six: "6",
  seven: "7",
  eight: "8",
  nine: "9",
  ten: "10",
  eleven: "11",
  twelve: "12",
  thirteen: "13",
  fourteen: "14",
  fifteen: "15",
  sixteen: "16",
  seventeen: "17",
  eighteen: "18",
  nineteen: "19",
  twenty: "20",
};

/**
 * Whether an answer means the same thing as the key.
 *
 * Case-insensitive, and number words are treated as their digits — "ten minutes" is
 * the same answer as "10 minutes". Nothing else is normalised: paraphrases that miss
 * the fact are misses, which is the honest reading of "did it answer".
 */
export function answersCorrectly(answer: string, fact: string): boolean {
  const normalize = (text: string): string =>
    text
      .toLowerCase()
      .replace(
        /\b(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty)\b/g,
        (word) => NUMBER_WORDS[word] ?? word,
      )
      .replace(/\s+/g, " ")
      .trim();
  return textIncludesAnswer(normalize(answer), normalize(fact));
}

/** Read the model config from flags/env; `undefined` keeps the run deterministic. */
export function modelFromEnv(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
): ModelOptions | undefined {
  const at = argv.indexOf("--model");
  const baseURL = at >= 0 ? argv[at + 1] : env.CONTEXT_BENCH_MODEL;
  if (!baseURL) return undefined;
  const nameAt = argv.indexOf("--model-name");
  return {
    baseURL,
    model: nameAt >= 0 ? (argv[nameAt + 1] ?? "local") : (env.CONTEXT_BENCH_MODEL_NAME ?? "local"),
    // `--no-think` is for llama.cpp's Qwen3 hybrids; other servers ignore it.
    ...(argv.includes("--no-think") ? { chatTemplateKwargs: { enable_thinking: false } } : {}),
    ...(argv.includes("--strict") ? { strict: true } : {}),
    // `--api-key` wins; the environment is for a key you do not want in shell history.
    ...(() => {
      const keyAt = argv.indexOf("--api-key");
      const apiKey = keyAt >= 0 ? argv[keyAt + 1] : env.CONTEXT_BENCH_API_KEY;
      return apiKey ? { apiKey } : {};
    })(),
  };
}
