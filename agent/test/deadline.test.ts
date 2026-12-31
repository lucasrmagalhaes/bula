/**
 * Prazo da pergunta e cancelamento. O provedor e o serviço de conhecimento são servidores HTTP
 * locais que recebem o pedido e não respondem: o que se confere é a conexão fechada do lado de lá.
 *
 * O relógio do prazo é simulado e só anda depois que o pedido chegou ao outro lado. Com prazo
 * curto e relógio de verdade, a máquina ocupada gastava o prazo antes de haver chamada a cortar.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { HumanMessage } from "@langchain/core/messages";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Agent, TurnTimeoutError } from "../src/agent/agent.js";
import { loadConfig } from "../src/config.js";
import { KnowledgeClient, type KnowledgeApi } from "../src/knowledge/client.js";
import { createChatModel } from "../src/llm/models.js";
import { buildApp } from "../src/server/app.js";
import { buildTools } from "../src/tools/index.js";
import { call, contextOf, FakeKnowledge, HOOKS_CHUNK, say, ScriptedChatModel } from "./fakes.js";

const THREAD = "0b9d6c3e-6f0a-4c59-9d5e-0d7b1f0a0009";
const TIMEOUT_MESSAGE =
  "a pergunta passou do limite de 0,2 s e foi interrompida; tente de novo ou divida em perguntas menores";

const servers: Server[] = [];
let app: FastifyInstance | undefined;

/** Teto da espera por algo que tem de acontecer: não atrasa o teste que passa. */
const WAIT = { timeout: 20_000 };

beforeEach(() => {
  // Só o que o código da casa usa. Sockets e o `poll` do vitest seguem no relógio de verdade.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});

/** Espera a chamada ficar em curso e então faz o prazo acabar. */
async function expire(inFlight: () => number, limitMs: number, calls = 1): Promise<void> {
  await expect.poll(inFlight, WAIT).toBe(calls);
  await vi.advanceTimersByTimeAsync(limitMs);
}

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  await app?.close();
  app = undefined;
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
});

/** Aceita o pedido e não responde. Conta os pedidos e as conexões que o outro lado fechou. */
async function hanging() {
  const seen = { requests: 0, hungUp: 0, url: "" };
  const server = createServer((_request, response) => {
    seen.requests += 1;
    response.on("close", () => (seen.hungUp += 1));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  seen.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return seen;
}

const search = call(["search_docs", { question: "hooks" }]);

function agentWith(
  knowledge: KnowledgeApi,
  turnTimeoutMs: number,
  model: ConstructorParameters<typeof Agent>[0]["model"] = new ScriptedChatModel([
    search,
    say("Antes [1]."),
  ]),
): Agent {
  return new Agent({
    model,
    tools: buildTools({ knowledge, timeoutMs: 60_000 }),
    systemPrompt: "p",
    maxSteps: 4,
    maxTurns: 10,
    turnTimeoutMs,
  });
}

const clientOf = (url: string) => new KnowledgeClient({ baseUrl: url, timeoutMs: 60_000 });

async function serve(agent: Agent): Promise<string> {
  app = await buildApp({ agent, config: loadConfig({ LOG_LEVEL: "silent" }), indexed: [] });
  return app.listen({ host: "127.0.0.1", port: 0 });
}

const post = (url: string, signal?: AbortSignal) =>
  fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ message: "Quando roda o onRequest?" }),
    signal,
  });

describe("prazo da pergunta", () => {
  it("fecha a chamada ao modelo em curso, sem tentar de novo", async () => {
    const provider = await hanging();
    const model = await createChatModel(
      loadConfig({
        LLM_PROVIDER: "anthropic",
        ANTHROPIC_API_KEY: "chave-de-teste",
        ANTHROPIC_API_URL: provider.url,
      }).llm,
    );
    const agent = agentWith(new FakeKnowledge(() => contextOf([])), 2_000, model);
    const failure = agent.ask("oi").catch((reason: unknown) => reason);
    await expire(() => provider.requests, 1_999);
    expect(provider.hungUp).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    const error = await failure;
    expect(error).toBeInstanceOf(TurnTimeoutError);
    expect((error as Error).message).toContain("passou do limite de 2 s");
    await expect.poll(() => provider.hungUp, WAIT).toBe(1);
    expect(provider.requests).toBe(1);
  });

  it("fecha a busca em curso, não chama o modelo de novo e a conversa continua", async () => {
    const service = await hanging();
    const model = new ScriptedChatModel([search, say("Oi.")]);
    const agent = agentWith(clientOf(service.url), 200, model);
    const failure = expect(agent.ask("hooks?", { threadId: THREAD })).rejects.toThrow(TIMEOUT_MESSAGE);
    await expire(() => service.requests, 200);
    await failure;
    await expect.poll(() => service.hungUp, WAIT).toBe(1);
    expect(model.calls).toHaveLength(1);
    expect((await agent.ask("oi", { threadId: THREAD })).answer).toBe("Oi.");
  });

  it("vale também para a chamada ao npm", async () => {
    const signals: (AbortSignal | null | undefined)[] = [];
    const fetch = (_url: unknown, init?: RequestInit) => {
      signals.push(init?.signal);
      return new Promise<Response>(() => undefined);
    };
    const agent = new Agent({
      model: new ScriptedChatModel([call(["npm_package", { name: "fastify" }]), say("x [1]")]),
      tools: buildTools({
        knowledge: new FakeKnowledge(() => contextOf([])),
        timeoutMs: 60_000,
        fetch: fetch,
      }),
      systemPrompt: "p",
      maxSteps: 4,
      maxTurns: 10,
      turnTimeoutMs: 200,
    });
    const failure = expect(agent.ask("versão?")).rejects.toThrow(TurnTimeoutError);
    await expire(() => signals.length, 200);
    await failure;
    expect(signals.map((signal) => signal?.aborted)).toEqual([true]);
  });

  it("conta a espera na fila da conversa, e quem desiste dela não trava a seguinte", async () => {
    const service = await hanging();
    const model = new ScriptedChatModel([search, say("Oi.")]);
    const agent = agentWith(clientOf(service.url), 400, model);
    const first = agent.ask("hooks?", { threadId: THREAD }).catch(() => "prazo");
    const leave = new AbortController();
    const second = agent
      .ask("desisti", { threadId: THREAD, signal: leave.signal })
      .catch((error: unknown) => error);
    // A terceira espera na fila até o fim do prazo dela, que é o mesmo da primeira.
    const third = agent.ask("na fila", { threadId: THREAD }).catch((error: unknown) => error);
    await expect.poll(() => service.requests, WAIT).toBe(1);
    leave.abort();
    // Sai da fila na hora, sem esperar a primeira nem chamar o modelo.
    expect(await second).toMatchObject({ message: "pergunta interrompida" });
    // Sem dar vez a outro código entre os dois prazos: a terceira não chega a herdar a vez.
    vi.advanceTimersByTime(400);
    expect(await first).toBe("prazo");
    expect(await third).toBeInstanceOf(TurnTimeoutError);
    expect((await agent.ask("oi", { threadId: THREAD })).answer).toBe("Oi.");
    expect(model.calls).toHaveLength(2);
  });

  it("quem chega à fila já cancelado sai na hora, sem esperar a vez", async () => {
    const service = await hanging();
    const model = new ScriptedChatModel([search, say("Oi.")]);
    const agent = agentWith(clientOf(service.url), 400, model);
    let firstEnded = false;
    const first = agent.ask("hooks?", { threadId: THREAD }).catch(() => (firstEnded = true));
    await expect.poll(() => service.requests, WAIT).toBe(1);
    // O relógio está parado: se esta esperasse a primeira, não terminaria nunca.
    await expect(
      agent.ask("cancelada", { threadId: THREAD, signal: AbortSignal.abort() }),
    ).rejects.toThrow("pergunta interrompida");
    expect(firstEnded).toBe(false);
    await vi.advanceTimersByTimeAsync(400);
    await first;
    expect((await agent.ask("oi", { threadId: THREAD })).answer).toBe("Oi.");
    expect(model.calls).toHaveLength(2);
  });

  it("a API responde 504 em português, e o streaming manda o evento de erro", async () => {
    const service = await hanging();
    const model = new ScriptedChatModel([search, search]);
    const address = await serve(agentWith(clientOf(service.url), 200, model));
    const pending = post(`${address}/v1/chat`);
    await expire(() => service.requests, 200);
    const response = await pending;
    expect(response.status).toBe(504);
    expect(await response.json()).toEqual({ error: "timeout", message: TIMEOUT_MESSAGE });
    const streaming = post(`${address}/v1/chat/stream`).then((reply) => reply.text());
    await expire(() => service.requests, 200, 2);
    const stream = await streaming;
    expect(stream).toContain(`event: error\ndata: ${JSON.stringify({ error: "timeout", message: TIMEOUT_MESSAGE })}`);
  });
});

describe("quem fecha a página no meio", () => {
  it.each(["/v1/chat", "/v1/chat/stream"])("%s cancela a busca em curso", async (path) => {
    const service = await hanging();
    const model = new ScriptedChatModel([search, say("Antes [1].")]);
    const address = await serve(agentWith(clientOf(service.url), 60_000, model));
    const leave = new AbortController();
    const pending = post(`${address}${path}`, leave.signal)
      .then((response) => response.text())
      .catch(() => "saiu");
    await expect.poll(() => service.requests, WAIT).toBe(1);
    leave.abort();
    expect(await pending).toBe("saiu");
    await expect.poll(() => service.hungUp, WAIT).toBe(1);
    expect(model.calls).toHaveLength(1);
    expect((await fetch(`${address}/health`)).status).toBe(200);
  });
});

describe("LLM_TIMEOUT_MS no Google", () => {
  const google = async () => {
    const { llm } = loadConfig({ LLM_PROVIDER: "google", LLM_MODEL: "gemini-teste", GOOGLE_API_KEY: "k" });
    return createChatModel({ ...llm, timeoutMs: 150 });
  };
  const aborted = (signal: AbortSignal) =>
    new Promise<never>((_resolve, reject) => {
      const fail = () => { reject(new DOMException("aborted", "AbortError")); };
      if (signal.aborted) fail();
      signal.addEventListener("abort", fail);
    });
  const MESSAGE = "o modelo não respondeu em 150 ms";

  it("corta a chamada que não responde, com e sem streaming", async () => {
    const signals: AbortSignal[] = [];
    vi.stubGlobal("fetch", (_url: unknown, init: { signal: AbortSignal }) => {
      signals.push(init.signal);
      return aborted(init.signal);
    });
    const model = await google();
    const invoked = expect(model.invoke([new HumanMessage("oi")])).rejects.toThrow(MESSAGE);
    await expire(() => signals.length, 150);
    await invoked;
    const read = async () => {
      for await (const chunk of await model.stream([new HumanMessage("oi")])) expect(chunk).toBeUndefined();
    };
    const streamed = expect(read()).rejects.toThrow(MESSAGE);
    await expire(() => signals.length, 150, 2);
    await streamed;
    expect(signals.every((signal) => signal.aborted)).toBe(true);
  });

  it("resposta que para no meio é erro, e não resposta curta", async () => {
    const event = { candidates: [{ content: { role: "model", parts: [{ text: "Metade" }] }, index: 0 }] };
    let requests = 0;
    vi.stubGlobal("fetch", (_url: unknown, init: { signal: AbortSignal }) => {
      requests += 1;
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\r\n\r\n`));
          init.signal.addEventListener("abort", () => { controller.close(); });
        },
      });
      return Promise.resolve(new Response(body, { headers: { "content-type": "text/event-stream" } }));
    });
    const agent = agentWith(new FakeKnowledge(() => contextOf([HOOKS_CHUNK])), 60_000, await google());
    const failure = expect(agent.ask("oi")).rejects.toThrow(MESSAGE);
    await expire(() => requests, 150);
    await failure;
  });
});
