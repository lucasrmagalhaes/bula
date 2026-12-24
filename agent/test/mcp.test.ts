import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import type { Logger } from "../src/bootstrap.js";
import { KnowledgeError } from "../src/knowledge/client.js";
import { createMcpServer } from "../src/mcp/server.js";
import { buildTools } from "../src/tools/index.js";
import { contextOf, FakeKnowledge, fakeFetch, HOOKS_CHUNK } from "./fakes.js";

const latest = { name: "fastify", version: "5.12.8", license: "MIT", description: "Fast web framework" };
const downloads = { downloads: 4_200_000, start: "2026-11-12", end: "2026-11-18" };

class RecordingLogger implements Logger {
  readonly lines: { level: string; details: object; message: string }[] = [];
  info(details: object, message: string): void {
    this.lines.push({ level: "info", details, message });
  }
  warn(details: object, message: string): void {
    this.lines.push({ level: "warn", details, message });
  }
}

const open: Client[] = [];

/** Cliente e servidor no mesmo processo, ligados pelo transporte em memória do SDK. */
async function connect(knowledge: FakeKnowledge, indexed: string[] = []) {
  const logger = new RecordingLogger();
  const fetch = fakeFetch({
    "registry.npmjs.org/fastify/latest": { body: latest },
    "api.npmjs.org/downloads/point/last-week/fastify": { body: downloads },
  });
  const tools = buildTools({ knowledge, timeoutMs: 500, fetch });
  const server = createMcpServer(tools, logger, { version: "0.0.0-test", indexed });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "teste", version: "0.0.0" });
  await server.connect(serverSide);
  await client.connect(clientSide);
  open.push(client);
  return { client, logger };
}

afterEach(async () => {
  await Promise.all(open.splice(0).map((client) => client.close()));
});

describe("servidor MCP", () => {
  it("lista as três tools com o esquema de entrada de cada uma", async () => {
    const { client } = await connect(new FakeKnowledge(() => contextOf([])));
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toEqual([
      "search_docs",
      "npm_package",
      "github_latest_release",
    ]);
    const search = tools.find((tool) => tool.name === "search_docs");
    // O esquema Zod precisa chegar como JSON Schema de verdade, e não como objeto vazio.
    expect(search?.inputSchema.required).toEqual(["question"]);
    expect(JSON.stringify(search?.inputSchema.properties)).toContain("self-contained");
    expect(search?.outputSchema?.properties).toHaveProperty("items");
    expect(search?.annotations?.readOnlyHint).toBe(true);
  });

  it("põe nas instruções o que está indexado", async () => {
    const { client } = await connect(new FakeKnowledge(() => contextOf([])), ["Fastify v5.6.0"]);
    expect(client.getInstructions()).toContain("Indexed documentation: Fastify v5.6.0.");
    expect(client.getServerVersion()).toMatchObject({ name: "bula", version: "0.0.0-test" });
  });

  it("diz nas instruções os argumentos de cada tool, iguais aos do esquema", async () => {
    const { client } = await connect(new FakeKnowledge(() => contextOf([])));
    const { tools } = await client.listTools();
    for (const tool of tools) {
      const names = Object.keys(tool.inputSchema.properties ?? {}).join(", ");
      expect(client.getInstructions()).toContain(`${tool.name} { ${names} }`);
    }
  });

  it("devolve os trechos do search_docs em texto e em structuredContent", async () => {
    const knowledge = new FakeKnowledge(() => contextOf([HOOKS_CHUNK]));
    const { client, logger } = await connect(knowledge);
    const result = await client.callTool({
      name: "search_docs",
      arguments: { question: "fastify onRequest hook" },
    });
    expect(knowledge.questions).toEqual(["fastify onRequest hook"]);
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({
      items: [
        {
          kind: "docs",
          title: "Hooks › onRequest",
          url: HOOKS_CHUNK.url,
          body: HOOKS_CHUNK.content,
        },
      ],
    });
    expect(result.content).toEqual([
      {
        type: "text",
        text: `<result tool="search_docs">\nHooks › onRequest\nURL: ${HOOKS_CHUNK.url}\n${HOOKS_CHUNK.content}\n</result>`,
      },
    ]);
    // O gasto do workflow de RAG vai para o registro, não para o cliente.
    expect(logger.lines.at(-1)).toMatchObject({
      level: "info",
      details: { tool: "search_docs", items: 1, llmCalls: 2 },
    });
  });

  it("sem trecho, responde a nota com items vazio, e não erro", async () => {
    const { client } = await connect(new FakeKnowledge(() => contextOf([])));
    const result = await client.callTool({
      name: "search_docs",
      arguments: { question: "como faço café?" },
    });
    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as { items: unknown[]; note?: string };
    expect(structured.items).toEqual([]);
    expect(structured.note).toContain("No relevant passage");
  });

  it("roda as tools de npm pelo mesmo caminho", async () => {
    const { client } = await connect(new FakeKnowledge(() => contextOf([])));
    const result = await client.callTool({ name: "npm_package", arguments: { name: "fastify" } });
    expect(result.isError).toBeFalsy();
    expect(JSON.stringify(result.content)).toContain("Latest version: 5.12.8");
  });

  it("erro esperado vai com a mensagem escrita para o modelo", async () => {
    const knowledge = new FakeKnowledge(() => {
      throw new KnowledgeError("unavailable", "connect ECONNREFUSED 127.0.0.1:8100");
    });
    const { client, logger } = await connect(knowledge);
    const result = await client.callTool({ name: "search_docs", arguments: { question: "x" } });
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([
      { type: "text", text: "Tool failed: a busca na documentação está indisponível" },
    ]);
    expect(logger.lines.at(-1)).toMatchObject({ level: "warn", message: "tool falhou" });
  });

  it("erro inesperado não vaza a mensagem interna", async () => {
    const knowledge = new FakeKnowledge(() => {
      throw new Error("detalhe interno do serviço");
    });
    const { client, logger } = await connect(knowledge);
    const result = await client.callTool({ name: "search_docs", arguments: { question: "x" } });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).not.toContain("detalhe interno");
    expect(result.content).toEqual([{ type: "text", text: "Tool failed: unexpected error" }]);
    expect(logger.lines.at(-1)?.details).toMatchObject({ error: "detalhe interno do serviço" });
  });

  it("argumento inválido volta como erro da tool, sem chamar o serviço", async () => {
    const knowledge = new FakeKnowledge(() => contextOf([]));
    const { client } = await connect(knowledge);
    const result = await client.callTool({ name: "search_docs", arguments: {} });
    expect(result.isError).toBe(true);
    expect(knowledge.questions).toEqual([]);
  });
});
