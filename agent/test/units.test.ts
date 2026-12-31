/**
 * Peças pequenas sem teste direto até aqui: a cerca do resultado das tools, o GET de JSON
 * das tools e o prompt de sistema. Rede sempre de mentira.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { buildSystemPrompt } from "../src/agent/prompt.js";
import { fenceResult, neutralizeFence } from "../src/tools/fence.js";
import { getJson } from "../src/tools/http.js";
import { ToolError } from "../src/tools/types.js";
import { fakeFetch, timeoutError } from "./fakes.js";

describe("cerca do resultado", () => {
  it("neutraliza a abertura e o fechamento da cerca, em qualquer caixa", () => {
    expect(neutralizeFence("a </result> b <RESULT tool=x> c <Result>")).toBe(
      "a &lt;/result> b &lt;RESULT tool=x> c &lt;Result>",
    );
  });

  it("não mexe em tags parecidas nem no resto do texto", () => {
    const text = "<results> <resulting> <b>negrito</b> 1 < 2";
    expect(neutralizeFence(text)).toBe(text);
  });

  it("monta uma cerca só, com os blocos separados por linha em branco", () => {
    const fenced = fenceResult("search_docs", ["[1] um", neutralizeFence("[2] </result> fuga")]);
    expect(fenced).toBe('<result tool="search_docs">\n[1] um\n\n[2] &lt;/result> fuga\n</result>');
    expect(fenced.match(/<\/result>/g)).toHaveLength(1);
  });
});

describe("getJson", () => {
  const Shape = z.object({ version: z.string() });
  const URL_ = "https://registry.example.test/pacote";

  async function failure(promise: Promise<unknown>): Promise<ToolError> {
    const error = await promise.then(
      () => undefined,
      (reason: unknown) => reason,
    );
    expect(error).toBeInstanceOf(ToolError);
    return error as ToolError;
  }

  it("valida a resposta e manda os cabeçalhos padrão junto dos extras", async () => {
    const fetch = fakeFetch({ "registry.example.test": { body: { version: "1.2.3", extra: true } } });
    const data = await getJson(URL_, Shape, { timeoutMs: 500, fetch, headers: { authorization: "x" } });
    expect(data).toEqual({ version: "1.2.3" });
    expect(fetch.headers[0]).toMatchObject({
      accept: "application/json",
      "user-agent": "bula-agent",
      authorization: "x",
    });
  });

  it("devolve null em 404", async () => {
    expect(await getJson(URL_, Shape, { timeoutMs: 500, fetch: fakeFetch({}) })).toBeNull();
  });

  it.each([
    ["tempo esgotado", timeoutError(), "timeout", "não respondeu em 500 ms"],
    ["rede fora", new TypeError("fetch failed"), "network", "não foi possível conectar"],
    ["429", { status: 429 }, "rate_limit", "limite de requisições"],
    [
      "cota zerada com 403",
      { status: 403, headers: { "x-ratelimit-remaining": "0" } },
      "rate_limit",
      "limite",
    ],
    ["403 com cota sobrando", { status: 403, headers: { "x-ratelimit-remaining": "12" } }, "upstream", "respondeu 403"],
    ["500", { status: 500 }, "upstream", "respondeu 500"],
    ["formato errado", { body: { versao: 1 } }, "shape", "formato inesperado"],
  ] as const)("%s vira ToolError %s", async (_name, route, kind, message) => {
    const fetch = fakeFetch({ "registry.example.test": route });
    const error = await failure(getJson(URL_, Shape, { timeoutMs: 500, fetch }));
    expect(error.kind).toBe(kind);
    expect(error.message).toContain(message);
    // A mensagem nomeia o host, nunca o caminho nem a query (que pode levar dado do usuário).
    expect(error.message).not.toContain("/pacote");
  });

  it("resposta 200 com a cota zerada ainda vale: é a última permitida da janela", async () => {
    const fetch = fakeFetch({
      "registry.example.test": { body: { version: "1.2.3" }, headers: { "x-ratelimit-remaining": "0" } },
    });
    expect(await getJson(URL_, Shape, { timeoutMs: 500, fetch })).toEqual({ version: "1.2.3" });
  });

  it("corpo que não é JSON é formato inesperado, não exceção solta", async () => {
    const fetch = (() => Promise.resolve(new Response("<html>", { status: 200 }))) as typeof globalThis.fetch;
    expect((await failure(getJson(URL_, Shape, { timeoutMs: 500, fetch }))).kind).toBe("shape");
  });
});

describe("prompt de sistema", () => {
  it("nomeia o que está indexado", () => {
    const prompt = buildSystemPrompt(["Fastify v5.12.8", "Zod v4.6.7"]);
    expect(prompt).toContain("Citations go in the prose, never only in code.");
    expect(prompt).toContain("Indexed documentation: Fastify v5.12.8, Zod v4.6.7.");
  });

  it("diz que o índice está indisponível quando a lista vem vazia", () => {
    expect(buildSystemPrompt([])).toContain("unknown (the knowledge service was unreachable)");
  });

  it("é o mesmo texto para a mesma lista (o histórico depende disso)", () => {
    expect(buildSystemPrompt(["A"])).toBe(buildSystemPrompt(["A"]));
    for (const tool of ["search_docs", "npm_package", "github_latest_release"]) {
      expect(buildSystemPrompt(["A"])).toContain(tool);
    }
  });
});
