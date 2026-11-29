/**
 * Servidor MCP por stdio: `pnpm --silent mcp`, ou `node dist/mcp.js` depois do build.
 *
 * O cliente (Claude Code, Cursor) sobe este processo e fala com ele pelo stdin e pelo
 * stdout. O stdout é o canal do protocolo: nada de `console.log` aqui, e o registro vai
 * para o stderr.
 */
import { readFileSync } from "node:fs";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { Logger } from "./bootstrap.js";
import { ConfigError, loadConfig, loadEnvFile } from "./config.js";
import { KnowledgeClient, type KnowledgeApi } from "./knowledge/client.js";
import { createMcpServer } from "./mcp/server.js";
import { buildTools } from "./tools/index.js";

const write = (details: object, message: string): void => {
  console.error(`[bula-mcp] ${message}`, Object.keys(details).length > 0 ? details : "");
};
const logger: Logger = { info: write, warn: write };

const STARTUP_TIMEOUT_MS = 3_000;

/** Uma tentativa só: o cliente espera o `initialize`, e o serviço pode nem estar no ar. */
async function listIndexed(knowledge: KnowledgeApi, url: string): Promise<string[]> {
  try {
    const { sources } = await knowledge.sources();
    return sources.map((source) => `${source.title} ${source.ref}`);
  } catch (error) {
    logger.warn(
      { url, error: error instanceof Error ? error.message : String(error) },
      "serviço de conhecimento indisponível na subida; as instruções saem sem a lista do índice",
    );
    return [];
  }
}

async function main(): Promise<void> {
  loadEnvFile();
  // Este processo não roda o modelo do agente: quem redige é o cliente. A configuração de
  // LLM do agente não se aplica, e a chave dele não é exigida. O gasto do search_docs vem
  // do LLM_PROVIDER do serviço de conhecimento, que é outro processo.
  const config = loadConfig({ ...process.env, LLM_PROVIDER: "offline" });
  const knowledge = new KnowledgeClient({
    baseUrl: config.knowledge.url,
    token: config.knowledge.token,
    timeoutMs: config.knowledge.timeoutMs,
  });
  const tools = buildTools({
    knowledge,
    timeoutMs: config.tools.timeoutMs,
    githubToken: config.tools.githubToken,
  });
  const { version } = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  ) as { version: string };

  // A leitura do índice segura o `initialize` do cliente. Com o tempo limite normal da
  // busca (45 s por padrão), um serviço que aceita a conexão e não responde travaria a
  // subida esse tempo todo. Por isso vai por um cliente com tempo curto.
  const startup = new KnowledgeClient({
    baseUrl: config.knowledge.url,
    token: config.knowledge.token,
    timeoutMs: Math.min(config.knowledge.timeoutMs, STARTUP_TIMEOUT_MS),
  });
  const indexed = await listIndexed(startup, config.knowledge.url);
  const server = createMcpServer(tools, logger, { version, indexed });
  await server.connect(new StdioServerTransport());
  // O cliente encerra o servidor fechando o stdin.
  process.stdin.on("end", () => {
    void server.close().finally(() => process.exit(0));
  });
  logger.info(
    { tools: tools.map((tool) => tool.name), knowledge: config.knowledge.url },
    "servidor MCP no ar por stdio",
  );
}

main().catch((error: unknown) => {
  console.error(error instanceof ConfigError ? error.message : error);
  process.exit(1);
});
