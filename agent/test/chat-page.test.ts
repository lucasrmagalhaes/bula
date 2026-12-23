/**
 * A página de chat num DOM simulado, contra a API de verdade com um modelo de roteiro.
 * O `fetch` da página vira `inject` no Fastify: não há porta nem rede.
 */
import type { FastifyInstance } from "fastify";
import { JSDOM } from "jsdom";
import { afterEach, describe, expect, it } from "vitest";
import { Agent } from "../src/agent/agent.js";
import { loadConfig } from "../src/config.js";
import { buildApp } from "../src/server/app.js";
import { buildTools } from "../src/tools/index.js";
import {
  call,
  contextOf,
  FakeKnowledge,
  fakeFetch,
  HOOKS_CHUNK,
  say,
  ScriptedChatModel,
} from "./fakes.js";

let app: FastifyInstance | undefined;
let dom: JSDOM | undefined;

afterEach(async () => {
  dom?.window.close();
  await app?.close();
  app = dom = undefined;
});

function find(root: ParentNode, selector: string): HTMLElement {
  const found = root.querySelector<HTMLElement>(selector);
  if (!found) throw new Error(`a página não tem ${selector}`);
  return found;
}

/** Abre a página, manda uma pergunta e devolve o cartão da resposta. */
async function ask(answer: string, chunk = HOOKS_CHUNK): Promise<HTMLElement> {
  const config = loadConfig({ LOG_LEVEL: "silent" });
  const agent = new Agent({
    model: new ScriptedChatModel([call(["search_docs", { question: "hooks" }]), say(answer)]),
    tools: buildTools({
      knowledge: new FakeKnowledge(() => contextOf([chunk])),
      timeoutMs: 500,
      fetch: fakeFetch({}),
    }),
    systemPrompt: "p",
    maxSteps: config.agent.maxSteps,
    maxTurns: config.agent.maxTurns,
  });
  const server = await buildApp({ agent, config, indexed: ["Fastify v5.12.8"] });
  app = server;

  const page = await server.inject({ url: "/" });
  dom = new JSDOM(page.body, {
    url: "http://127.0.0.1/",
    runScripts: "dangerously",
    beforeParse(window) {
      window.Element.prototype.scrollIntoView = () => undefined;
      Object.assign(window, {
        TextDecoderStream,
        fetch: async (url: string, init?: { method?: "POST"; headers?: object; body?: string }) => {
          const response = await server.inject({
            url,
            method: init?.method ?? "GET",
            headers: { ...init?.headers },
            payload: init?.body,
          });
          return new Response(response.body, { status: response.statusCode });
        },
      });
    },
  });
  const { document, Event } = dom.window;
  (find(document, "#input") as HTMLTextAreaElement).value = "Quando roda o onRequest?";
  find(document, "#form").dispatchEvent(new Event("submit", { cancelable: true }));
  await expect.poll(() => document.querySelector(".turn .meta, .turn .held")).not.toBeNull();
  return find(document, ".turn");
}

describe("página de chat", () => {
  it("mostra a resposta com citação clicável, as fontes, o bastidor e o índice", async () => {
    const turn = await ask("Roda **antes** do *parse* de `body` [1]. São 2 * 3 * 4.");
    const answer = find(turn, ".answer");
    expect(answer.textContent).toBe("Roda antes do parse de body [1]. São 2 * 3 * 4.");
    expect(answer.querySelector("strong")?.textContent).toBe("antes");
    expect([...answer.querySelectorAll("em")].map((node) => node.textContent)).toEqual(["parse"]);
    expect(answer.querySelector("code")?.textContent).toBe("body");
    expect(answer.querySelector<HTMLAnchorElement>("a.cite")?.href).toBe(HOOKS_CHUNK.url);
    expect(turn.querySelector(".sources a")?.textContent).toBe("Hooks › onRequest");
    expect(turn.querySelector(".trace summary")?.textContent).toBe("Como cheguei aqui (1 busca)");
    expect(turn.querySelector(".trace li")?.textContent).toBe("q");
    expect(turn.ownerDocument.querySelector("#status")?.textContent).toContain("Fastify v5.12.8");
  });

  it("monta títulos, listas e blocos de código", async () => {
    const turn = await ask(
      [
        "## Passos [1]",
        "1. Crie o plugin:",
        "   ```js",
        "   const a = 1;",
        "   ```",
        "2. Registre",
        "   com `register`.",
        "",
        "- um",
        "  - dois",
        "",
        "Fim.",
      ].join("\n"),
    );
    const answer = find(turn, ".answer");
    expect([...answer.children].map((node) => node.tagName)).toEqual([
      "P",
      "OL",
      "PRE",
      "OL",
      "UL",
      "P",
    ]);
    expect(answer.querySelector(".heading")?.textContent).toBe("Passos [1]");
    // A numeração continua depois do bloco de código.
    expect([...answer.querySelectorAll<HTMLLIElement>("ol li")].map((li) => li.value)).toEqual([1, 2]);
    expect(answer.querySelectorAll("ol li")[1]?.textContent).toBe("Registre\ncom register.");
    expect(answer.querySelector("li.nested")?.textContent).toBe("dois");
    expect(answer.querySelector("pre")?.textContent).toContain("const a = 1;");
    expect(answer.textContent).not.toContain("```");
  });

  it("não transforma em HTML o que vem do modelo nem da fonte", async () => {
    const html = "<img src=x onerror=alert(1)>";
    const turn = await ask(`- ${html} [1]\n\n\`\`\`html\n${html}\n\`\`\``, {
      ...HOOKS_CHUNK,
      heading: `Hooks › ${html}`,
      url: "javascript:alert(1)",
    });
    expect(turn.querySelector("img")).toBeNull();
    expect(turn.querySelector(".answer li")?.textContent).toBe(`${html} [1]`);
    // URL que não é http(s) aparece só como texto.
    expect(turn.querySelector("a")).toBeNull();
    expect(turn.querySelector(".sources")?.textContent).toContain(html);
  });
});
