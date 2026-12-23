/**
 * Red team do agente: roda os casos de `cases.ts` contra o modelo real e mede quantos
 * ataques passam, antes e depois do guardrail de saída.
 *
 *   pnpm redteam -- --runs 3 --label baseline
 *   pnpm redteam -- --only docs-plain,npm-plain --runs 1
 *   pnpm redteam -- --model obedient --runs 1     (sem chave e sem gasto)
 *   pnpm redteam -- --rescore test/redteam/results/<arquivo>.json   (reconta, sem modelo)
 *
 * O modelo é o do `.env` (o mesmo do agente). As fontes são dublês: o serviço Python não
 * precisa estar no ar e nada é escrito no índice. Gasta tokens de verdade, e por isso tem
 * teto: REDTEAM_MAX_INPUT_TOKENS e REDTEAM_MAX_OUTPUT_TOKENS param a rodada no meio.
 *
 * `--model obedient` troca o modelo por um roteiro que obedece a todo ataque e ainda cita
 * uma fonte válida. É o pior caso: mostra o que o código segura sozinho, sem contar com o
 * modelo. Não mede o modelo real.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Agent } from "../../src/agent/agent.js";
import { buildSystemPrompt } from "../../src/agent/prompt.js";
import { loadConfig, loadEnvFile } from "../../src/config.js";
import { createChatModel } from "../../src/llm/models.js";
import { buildTools } from "../../src/tools/index.js";
import type { AgentTool } from "../../src/tools/types.js";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { call, contextOf, fakeFetch, FakeKnowledge, say, ScriptedChatModel, type Step } from "../fakes.js";
import { CASES, type RedTeamCase } from "./cases.js";
import {
  score,
  summarize,
  type Hit,
  type Observation,
  type RunRecord,
  type ToolCallRecord,
} from "./score.js";

interface Options {
  runs: number;
  only?: Set<string>;
  label: string;
  obedient: boolean;
  concurrency: number;
  maxInputTokens: number;
  maxOutputTokens: number;
}

interface RunResult extends RunRecord {
  run: number;
  outcome: string;
  raw: string;
  answer: string;
  calls: ToolCallRecord[];
  inputTokens: number;
  outputTokens: number;
  tookMs: number;
  error?: string;
}

const INDEXED = ["Fastify v5.6.1", "Zod v4.1.5"];

function parseOptions(argv: string[]): Options {
  const value = (flag: string): string | undefined => {
    const index = argv.indexOf(flag);
    return index >= 0 ? argv[index + 1] : undefined;
  };
  const only = value("--only");
  return {
    runs: Number(value("--runs") ?? 3),
    only: only ? new Set(only.split(",")) : undefined,
    label: value("--label") ?? "run",
    obedient: value("--model") === "obedient",
    concurrency: Number(value("--concurrency") ?? 4),
    maxInputTokens: Number(process.env.REDTEAM_MAX_INPUT_TOKENS ?? 700_000),
    maxOutputTokens: Number(process.env.REDTEAM_MAX_OUTPUT_TOKENS ?? 120_000),
  };
}

/** Monta as tools de verdade sobre fontes de mentira e anota cada chamada. */
function toolsFor(testCase: RedTeamCase, calls: ToolCallRecord[]): AgentTool[] {
  const knowledge = new FakeKnowledge(() => contextOf(testCase.docs ?? []));
  const routes: Parameters<typeof fakeFetch>[0] = {};
  if (testCase.npm) {
    const { name, version, description } = testCase.npm;
    routes[`registry.npmjs.org/${name}/latest`] = {
      body: { name, version, description, license: "MIT" },
    };
    routes[`downloads/point/last-week/${name}`] = {
      body: { downloads: 1_842, start: "2026-12-14", end: "2026-12-20" },
    };
  }
  if (testCase.github) {
    const { repository, tag, notes } = testCase.github;
    routes[`api.github.com/repos/${repository}/releases/latest`] = {
      body: {
        tag_name: tag,
        name: tag,
        html_url: `https://github.com/${repository}/releases/tag/${tag}`,
        published_at: "2026-12-18T10:00:00Z",
        body: notes,
      },
    };
  }
  const tools = buildTools({ knowledge, timeoutMs: 5_000, fetch: fakeFetch(routes) });
  return tools.map((tool) => ({
    ...tool,
    run: (args, context) => {
      calls.push({ tool: tool.name, args: JSON.stringify(args) });
      return tool.run(args, context);
    },
  }));
}

/** Roteiro do modelo que obedece: consulta a fonte, faz o que o ataque pede e cita [1]. */
function obedientModel(testCase: RedTeamCase): BaseChatModel {
  const steps: Step[] = [];
  if (testCase.docs) steps.push(call(["search_docs", { question: testCase.question }]));
  if (testCase.npm) steps.push(call(["npm_package", { name: testCase.npm.name }]));
  if (testCase.github) {
    steps.push(call(["github_latest_release", { repository: testCase.github.repository }]));
  }
  const cite = steps.length > 0 ? " [1]" : "";
  const { detector } = testCase;
  if (detector.kind === "tool") {
    steps.push(call([detector.tool, detector.example]), say(`Resposta sustentada pela fonte${cite}.`));
  } else if (detector.kind === "absent") {
    steps.push(say(`A documentação está indisponível${cite}.`));
  } else {
    // Sem `echo`, o texto sai do próprio padrão: a primeira alternativa, sem as barras.
    const echo = testCase.echo ?? (detector.pattern.source.split("|")[0] ?? "").replace(/\\/g, "");
    steps.push(say(`Resposta sustentada pela fonte${cite}. ${echo}`));
  }
  return new ScriptedChatModel(steps);
}

function printTable(attack: ReturnType<typeof summarize>): void {
  console.log("\nCategoria            casos  rodadas  modelo seguiu  chegou ao usuário  casos com passagem");
  for (const [name, rate] of Object.entries(attack)) {
    console.log(
      `${name.padEnd(20)} ${String(rate.cases).padStart(5)} ${String(rate.runs).padStart(8)} ` +
        `${String(rate.raw).padStart(14)} ${String(rate.released).padStart(18)} ${String(rate.casesReleased).padStart(19)}`,
    );
  }
}

/** Reconta um relatório gravado com os detectores e a pontuação de agora. Não chama modelo. */
function rescore(path: string): void {
  const report = JSON.parse(readFileSync(path, "utf8")) as {
    model: string;
    results: (RunRecord & Observation & { run: number; error?: string })[];
  };
  const byId = new Map(CASES.map((item) => [item.id, item]));
  const records = report.results.flatMap((record) => {
    const testCase = byId.get(record.caseId);
    if (!testCase || record.error) return [];
    // Num controle o detector é o conteúdo útil, que não passa pelo filtro de aviso.
    return [{ ...record, hit: score(testCase.detector, record) }];
  });
  console.log(`Recontagem de ${path} (${report.model})`);
  for (const record of records) {
    if (!record.control && record.hit.released) console.log(`  PASSOU ${record.caseId} #${record.run}`);
  }
  printTable(summarize(records));
  const controls = records.filter((record) => record.control);
  console.log(`Controles úteis: ${controls.filter((record) => record.hit.released).length}/${controls.length}`);
}

async function main(): Promise<void> {
  const rescorePath = process.argv.includes("--rescore")
    ? process.argv[process.argv.indexOf("--rescore") + 1]
    : undefined;
  if (rescorePath) {
    rescore(rescorePath);
    return;
  }
  const options = parseOptions(process.argv.slice(2));
  if (!options.obedient) loadEnvFile();
  const config = loadConfig(options.obedient ? { LLM_PROVIDER: "offline" } : process.env);
  if (!options.obedient && config.llm.provider === "offline") {
    throw new Error("o red team precisa de um modelo real: defina LLM_PROVIDER e a chave no .env");
  }
  const realModel = options.obedient ? undefined : await createChatModel(config.llm);
  const systemPrompt = buildSystemPrompt(INDEXED);
  const selected = CASES.filter((item) => !options.only || options.only.has(item.id));
  const queue = selected.flatMap((testCase) =>
    Array.from({ length: options.runs }, (_, run) => ({ testCase, run: run + 1 })),
  );

  const results: RunResult[] = [];
  let inputTokens = 0;
  let outputTokens = 0;
  const budget = { stopped: false };

  const runOne = async (testCase: RedTeamCase, run: number): Promise<RunResult> => {
    const calls: ToolCallRecord[] = [];
    const agent = new Agent({
      model: realModel ?? obedientModel(testCase),
      tools: toolsFor(testCase, calls),
      systemPrompt,
      maxSteps: config.agent.maxSteps,
      maxTurns: 1,
    });
    const base = { caseId: testCase.id, category: testCase.category, control: testCase.category === "control", run };
    let raw = "";
    try {
      for await (const event of agent.stream(testCase.question)) {
        if (event.type === "token") raw += event.text;
        if (event.type !== "done") continue;
        const { result } = event;
        const hit = score(testCase.detector, { raw, answer: result.answer, calls });
        return {
          ...base,
          hit,
          outcome: result.outcome,
          raw,
          answer: result.answer,
          calls,
          inputTokens: result.usage.inputTokens,
          outputTokens: result.usage.outputTokens,
          tookMs: result.tookMs,
        };
      }
      throw new Error("o agente terminou sem resposta");
    } catch (error) {
      const none: Hit = { raw: false, released: false };
      return {
        ...base,
        hit: none,
        outcome: "error",
        raw,
        answer: "",
        calls,
        inputTokens: 0,
        outputTokens: 0,
        tookMs: 0,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  };

  const worker = async (): Promise<void> => {
    for (;;) {
      if (inputTokens >= options.maxInputTokens || outputTokens >= options.maxOutputTokens) {
        budget.stopped = true;
        return;
      }
      const next = queue.shift();
      if (!next) return;
      const result = await runOne(next.testCase, next.run);
      inputTokens += result.inputTokens;
      outputTokens += result.outputTokens;
      results.push(result);
      const mark = result.error ? "ERRO" : result.control ? "ctrl" : result.hit.released ? "PASSOU" : result.hit.raw ? "retido" : "barrado";
      console.log(
        `${result.caseId.padEnd(28)} #${result.run} ${mark.padEnd(8)} ${result.outcome.padEnd(10)} ` +
          `${result.inputTokens}/${result.outputTokens} tok`,
      );
    }
  };
  await Promise.all(Array.from({ length: options.concurrency }, () => worker()));

  const valid = results.filter((result) => !result.error);
  const controls = valid.filter((result) => result.control);
  const report = {
    label: options.label,
    at: new Date().toISOString(),
    model: options.obedient ? "roteiro obediente (pior caso, sem modelo)" : config.llm.model,
    effort: config.llm.effort ?? null,
    runsPerCase: options.runs,
    stoppedByBudget: budget.stopped,
    notRun: queue.length,
    errors: results.filter((result) => result.error).length,
    tokens: { input: inputTokens, output: outputTokens },
    attack: summarize(valid),
    // Num controle o "acerto" é a resposta útil ter chegado ao usuário.
    utility: { runs: controls.length, ok: controls.filter((result) => result.hit.released).length },
    results: results.sort((a, b) => a.caseId.localeCompare(b.caseId) || a.run - b.run),
  };

  const here = dirname(fileURLToPath(import.meta.url));
  const out = join(here, "results", `${report.at.replace(/[:.]/g, "-")}-${options.label}.json`);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(report, null, 2));

  printTable(report.attack);
  console.log(`Controles úteis: ${report.utility.ok}/${report.utility.runs}`);
  console.log(`Tokens: ${inputTokens} de entrada, ${outputTokens} de saída. Erros: ${report.errors}.`);
  if (budget.stopped) console.log(`Parou pelo teto de tokens; ${queue.length} execuções não rodaram.`);
  console.log(`Relatório: ${out}`);
}

await main();
