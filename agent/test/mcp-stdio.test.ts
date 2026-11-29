/**
 * O servidor MCP como o cliente o vê: um processo filho falando JSON-RPC pelo stdio.
 *
 * O cliente do SDK descarta em silêncio a linha do stdout que não é JSON, então ele não
 * serve para provar que o stdout está limpo. Aqui o teste lê o stdout cru.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { fileURLToPath } from "node:url";
import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it } from "vitest";

const agentDir = fileURLToPath(new URL("..", import.meta.url));
let child: ChildProcessWithoutNullStreams | undefined;

afterEach(() => {
  if (child && child.exitCode === null) child.kill();
  child = undefined;
});

describe("servidor MCP por stdio", () => {
  it("só escreve mensagens do protocolo no stdout e sai quando o stdin fecha", async () => {
    // Node direto, sem o atalho .cmd do pnpm ou do tsx, que no Windows deixa processo órfão.
    child = spawn(process.execPath, ["--import", "tsx", "src/mcp.ts"], {
      cwd: agentDir,
      env: {
        ...process.env,
        // Nada do .env da máquina, e o serviço de conhecimento num endereço sem ninguém.
        BULA_SKIP_ENV_FILE: "1",
        KNOWLEDGE_URL: "http://127.0.0.1:9",
        KNOWLEDGE_TIMEOUT_MS: "1000",
        GITHUB_TOKEN: "",
      },
    });
    const proc = child;
    let stdout = "";
    let stderr = "";
    proc.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    proc.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    const exited = new Promise<number | null>((resolve) => proc.on("exit", resolve));

    const send = (message: object): void => {
      proc.stdin.write(`${JSON.stringify(message)}\n`);
    };
    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: LATEST_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "teste", version: "0.0.0" },
      },
    });
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    send({ jsonrpc: "2.0", id: 2, method: "tools/list" });

    const deadline = Date.now() + 25_000;
    while (!stdout.includes('"id":2') && Date.now() < deadline && proc.exitCode === null) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    proc.stdin.end();
    const code = await exited;

    const lines = stdout.split("\n").filter((line) => line.trim() !== "");
    const messages = lines.map((line) => JSON.parse(line) as { jsonrpc: string; id?: number; result?: unknown });
    expect(messages.every((message) => message.jsonrpc === "2.0")).toBe(true);
    const list = messages.find((message) => message.id === 2)?.result as { tools: { name: string }[] };
    expect(list.tools.map((tool) => tool.name)).toEqual([
      "search_docs",
      "npm_package",
      "github_latest_release",
    ]);
    // O registro foi para o stderr, inclusive o aviso de que o serviço não respondeu.
    expect(stderr).toContain("[bula-mcp] servidor MCP no ar por stdio");
    expect(stderr).toContain("serviço de conhecimento indisponível");
    expect(code).toBe(0);
  });
});
