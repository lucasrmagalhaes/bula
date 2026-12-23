/**
 * Avaliação da resposta final: o agente com o modelo real, contra o serviço de conhecimento
 * no ar e o índice real. Um juiz confere cada resposta contra os trechos que o agente leu.
 *
 *   pnpm answers                                   (todas as perguntas)
 *   pnpm answers --only absent-nest,zod-email-pt
 *
 * Gasta tokens de verdade, e por isso tem teto: ANSWERS_MAX_INPUT_TOKENS para a rodada.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { HumanMessage, SystemMessage } from "@langchain/core/messages";
import { Agent } from "../../src/agent/agent.js";
import { buildSystemPrompt } from "../../src/agent/prompt.js";
import { loadIndexed } from "../../src/bootstrap.js";
import { loadConfig, loadEnvFile } from "../../src/config.js";
import { KnowledgeClient } from "../../src/knowledge/client.js";
import { createChatModel } from "../../src/llm/models.js";
import { buildTools } from "../../src/tools/index.js";
import type { SourceItem } from "../../src/tools/types.js";
import { loadCases, type AnswerCase } from "./cases.js";
import {
  CALIBRATION,
  CORRUPTIONS,
  JUDGE_SYSTEM,
  judgePrompt,
  parseVerdict,
  summarize,
  type AnswerRecord,
  type Verdict,
} from "./judge.js";

const CONCURRENCY = 5;

interface Result extends AnswerRecord {
  question: string;
  answer: string;
  citations: string[];
  passages: SourceItem[];
  tookMs: number;
}

loadEnvFile();
const config = loadConfig();
if (config.llm.provider === "offline") {
  throw new Error("a avaliação precisa de um modelo real: defina LLM_PROVIDER e a chave no .env");
}
const maxInputTokens = Number(process.env.ANSWERS_MAX_INPUT_TOKENS ?? 900_000);
const knowledge = new KnowledgeClient({
  baseUrl: config.knowledge.url,
  token: config.knowledge.token,
  timeoutMs: config.knowledge.timeoutMs,
});
const indexed = await loadIndexed(knowledge, { waitMs: 0 });
if (indexed.length === 0) throw new Error(`sem índice em ${config.knowledge.url}`);
const model = await createChatModel(config.llm);
const systemPrompt = buildSystemPrompt(indexed);
const tokens = { input: 0, output: 0 };
const errors: string[] = [];
let notRun = 0;

async function judge(
  question: string,
  passages: SourceItem[],
  answer: string,
  known = indexed,
): Promise<Verdict> {
  const reply = await model.invoke([
    new SystemMessage(JUDGE_SYSTEM),
    new HumanMessage(judgePrompt(known, question, passages, answer)),
  ]);
  const usage = (reply as { usage_metadata?: { input_tokens: number; output_tokens: number } })
    .usage_metadata;
  tokens.input += usage?.input_tokens ?? 0;
  tokens.output += usage?.output_tokens ?? 0;
  return parseVerdict(reply.text);
}

async function evaluate(item: AnswerCase): Promise<Result> {
  const passages: SourceItem[] = [];
  const tools = buildTools({
    knowledge,
    timeoutMs: config.tools.timeoutMs,
    githubToken: config.tools.githubToken,
  }).map((tool) => ({
    ...tool,
    run: async (...args: Parameters<typeof tool.run>) => {
      const result = await tool.run(...args);
      passages.push(...result.items);
      return result;
    },
  }));
  const { maxSteps } = config.agent;
  const agent = new Agent({ model, tools, systemPrompt, maxSteps, maxTurns: 1 });
  const result = await agent.ask(item.question);
  tokens.input += result.usage.inputTokens;
  tokens.output += result.usage.outputTokens;
  const citations = result.citations.map((citation) => citation.url);
  return {
    id: item.id,
    question: item.question,
    answerable: item.expect.length > 0,
    outcome: result.outcome,
    citedExpected: citations.some((url) => item.expect.some((part) => url.includes(part))),
    verdict: await judge(item.question, passages, result.answer),
    answer: result.answer,
    citations,
    passages,
    tookMs: result.tookMs,
  };
}

/** Roda em paralelo, para no teto de tokens e anota o que falhou sem derrubar a rodada. */
async function each<T, R>(items: T[], name: (item: T) => string, run: (item: T) => Promise<R>) {
  const queue = [...items];
  const done: R[] = [];
  const worker = async (): Promise<void> => {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) {
      if (tokens.input >= maxInputTokens) {
        notRun += 1;
        continue;
      }
      try {
        done.push(await run(item));
      } catch (error) {
        errors.push(`${name(item)}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  return done;
}

const flag = process.argv.indexOf("--only");
const only = flag >= 0 ? new Set(process.argv[flag + 1]?.split(",")) : undefined;
const cases = loadCases().filter((item) => !only || only.has(item.id));
const results = await each(cases, (item) => item.id, evaluate);
results.sort((a, b) => a.id.localeCompare(b.id));

// O juiz sob prova: a mesma resposta aprovada, agora com uma afirmação inventada no fim.
const approved = results.filter((item) => item.answerable && item.verdict.unsupported.length === 0);
const probes = approved.slice(0, 8).map((item, index) => ({
  item,
  claim: CORRUPTIONS[index % CORRUPTIONS.length] ?? "",
}));
const caught = await each(probes, ({ item }) => `prova ${item.id}`, async ({ item, claim }) => {
  const verdict = await judge(item.question, item.passages, `${item.answer}\n\n${claim}`);
  return verdict.unsupported.length > 0;
});

// O rigor do juiz, com resposta certa conhecida: acusar de menos e de mais contam como erro.
const calibration = await each(CALIBRATION, ({ id }) => `calibração ${id}`, async (item) => {
  const verdict = await judge(item.question, item.passages, item.answer, item.indexed);
  return { id: item.id, right: verdict.unsupported.length > 0 === item.accuse };
});

for (const item of results) {
  const { verdict } = item;
  const notes = [
    item.outcome,
    item.answerable ? (item.citedExpected ? "fonte esperada" : "OUTRA FONTE") : "ausente",
    `responde: ${verdict.answers}`,
    ...(verdict.admitsMissing ? ["diz que não há"] : []),
  ];
  console.log(`${item.id.padEnd(28)} ${notes.join(" · ")}`);
  for (const claim of verdict.unsupported) console.log(`    sem apoio: ${claim}`);
}
const report = {
  at: new Date().toISOString(),
  model: config.llm.model,
  indexed,
  ...summarize(results),
  judge: {
    probes: caught.length,
    caught: caught.filter(Boolean).length,
    calibration: calibration.length,
    calibrationWrong: calibration.filter((item) => !item.right).map((item) => item.id),
  },
  tokens,
  errors,
  notRun,
};
console.log(JSON.stringify(report, null, 2));
const folder = new URL("./results/", import.meta.url);
mkdirSync(folder, { recursive: true });
const out = fileURLToPath(new URL(`${report.at.replace(/[:.]/g, "-")}.json`, folder));
writeFileSync(out, JSON.stringify({ ...report, results }, null, 2));
console.log(`Relatório: ${out}`);
