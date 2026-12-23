/**
 * Confere o compose de pé, com a documentação de exemplo indexada: a API do agente e o
 * servidor MCP, os dois contra o serviço de conhecimento de verdade. Sem dependências.
 *
 *   node scripts/smoke-compose.mjs
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

const AGENT = process.env.AGENT_URL ?? "http://127.0.0.1:8200";
const QUESTION = "How do I configure retries?";

const health = await (await fetch(`${AGENT}/health`)).json();
assert.deepEqual(health.indexed, ["Exemplo local"]);

const response = await fetch(`${AGENT}/v1/chat`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ message: QUESTION }),
});
const chat = await response.json();
assert.equal(response.status, 200, JSON.stringify(chat));
assert.equal(chat.outcome, "answered", JSON.stringify(chat));
assert.ok(chat.citations.some((item) => item.url.startsWith("https://docs.example.test/")));
console.log(`API: ${chat.outcome}, ${chat.citations.length} fonte(s)`);

const child = spawn("docker", ["compose", "exec", "-T", "agent", "node", "dist/mcp.js"], {
  stdio: ["pipe", "pipe", "inherit"],
});
const timer = setTimeout(() => {
  console.error("o servidor MCP não respondeu em 60 s");
  child.kill();
  process.exit(1);
}, 60_000);
const waiting = new Map();
createInterface({ input: child.stdout }).on("line", (line) => {
  // Linha que não é JSON quebra aqui de propósito: o stdout é o canal do protocolo.
  const message = JSON.parse(line);
  waiting.get(message.id)?.(message);
});
const write = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const request = (id, method, params) =>
  new Promise((resolve) => {
    waiting.set(id, resolve);
    write({ id, method, params });
  });

const started = await request(1, "initialize", {
  protocolVersion: "2025-06-18",
  capabilities: {},
  clientInfo: { name: "smoke", version: "0.0.0" },
});
assert.match(started.result.instructions, /Exemplo local/);
write({ method: "notifications/initialized" });
const { result } = await request(2, "tools/call", {
  name: "search_docs",
  arguments: { question: QUESTION },
});
const text = result.content.map((item) => item.text ?? "").join("\n");
assert.ok(!result.isError, text);
assert.match(text, /https:\/\/docs\.example\.test\//);
console.log(`MCP: search_docs devolveu ${text.length} caracteres`);
clearTimeout(timer);
child.stdin.end();
