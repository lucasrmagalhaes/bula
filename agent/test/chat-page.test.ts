/**
 * A página de chat num DOM simulado, contra a API de verdade com um modelo de roteiro.
 * A API escuta numa porta livre da própria máquina: o streaming e a desconexão são reais.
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
  type Step,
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

interface Page {
  document: Document;
  model: ScriptedChatModel;
  send: (message: string) => void;
}

/** Sobe a API numa porta livre e abre a página nela. */
async function open(steps: Step[], knowledge: FakeKnowledge): Promise<Page> {
  const config = loadConfig({ LOG_LEVEL: "silent" });
  const model = new ScriptedChatModel(steps);
  const agent = new Agent({
    model,
    tools: buildTools({ knowledge, timeoutMs: 5_000, fetch: fakeFetch({}) }),
    systemPrompt: "p",
    maxSteps: config.agent.maxSteps,
    maxTurns: config.agent.maxTurns,
  });
  app = await buildApp({ agent, config, indexed: ["Fastify v5.12.8"] });
  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  dom = new JSDOM(await (await fetch(address)).text(), {
    url: address,
    runScripts: "dangerously",
    beforeParse(window) {
      window.Element.prototype.scrollIntoView = () => undefined;
      // O jsdom não tem fetch; o do Node só aceita o AbortController do próprio Node.
      Object.assign(window, {
        TextDecoderStream,
        AbortController,
        fetch: (path: string, init?: RequestInit) => fetch(new URL(path, address), init),
      });
    },
  });
  const { document, Event } = dom.window;
  return {
    document,
    model,
    send: (message) => {
      (find(document, "#input") as HTMLTextAreaElement).value = message;
      find(document, "#form").dispatchEvent(new Event("submit", { cancelable: true }));
    },
  };
}

/** Manda uma pergunta e devolve o cartão da resposta pronta. */
async function ask(answer: string, chunk = HOOKS_CHUNK): Promise<HTMLElement> {
  const { document, send } = await open(
    [call(["search_docs", { question: "hooks" }]), say(answer)],
    new FakeKnowledge(() => contextOf([chunk])),
  );
  send("Quando roda o onRequest?");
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

  it("cola no bloco de código a citação que vem sozinha logo depois dele", async () => {
    const turn = await ask(
      [
        "Use `z.email()` [1]:",
        "",
        "```ts",
        "z.email();",
        "```",
        "[1]",
        "",
        "Outro:",
        "",
        "```ts",
        "z.url();",
        "```",
        "[1] traz o resto.",
      ].join("\n"),
    );
    const answer = find(turn, ".answer");
    expect([...answer.children].map((node) => `${node.tagName}.${node.className}`)).toEqual([
      "P.",
      "PRE.",
      "P.code-cite",
      "P.",
      "PRE.",
      "P.",
    ]);
    const caption = find(answer, ".code-cite");
    expect(caption.textContent).toBe("fonte [1]");
    expect(caption.querySelector<HTMLAnchorElement>("a.cite")?.href).toBe(HOOKS_CHUNK.url);
    // Com texto na mesma linha, a citação abre um parágrafo comum.
    expect(answer.lastElementChild?.textContent).toBe("[1] traz o resto.");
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

  it("para a resposta em andamento e a conversa segue na pergunta seguinte", async () => {
    let searches = 0;
    const knowledge = new FakeKnowledge(async () => {
      searches += 1;
      if (searches === 2) await new Promise((resolve) => setTimeout(resolve, 400));
      return contextOf([HOOKS_CHUNK]);
    });
    const search = call(["search_docs", { question: "hooks" }]);
    const { document, model, send } = await open(
      [search, say("Antes do parse [1]."), search, say("De nada.")],
      knowledge,
    );
    const metas = () => [...document.querySelectorAll(".turn .meta")].map((n) => n.textContent);
    const stop = find(document, "#stop");

    send("Quando roda o onRequest?");
    expect(stop.hidden).toBe(false);
    await expect.poll(() => metas().length).toBe(1);
    expect(stop.hidden).toBe(true);

    send("E o onSend?");
    await expect.poll(() => searches).toBe(2);
    stop.click();
    await expect.poll(() => metas()[1]).toBe("interrompida");
    expect(document.querySelector(".steps")).toBeNull();

    send("Obrigado!");
    await expect.poll(() => metas().length).toBe(3);
    // Mesma conversa: a quarta chamada ao modelo leva os três turnos, sem busca em aberto.
    const sent = (model.calls[3] ?? []).slice(1).map((message) => message.type);
    expect(sent).toEqual(["human", "ai", "tool", "ai", "human", "ai", "tool", "human"]);
  });

  it("parar a primeira pergunta não perde a conversa", async () => {
    let searches = 0;
    const knowledge = new FakeKnowledge(async () => {
      searches += 1;
      await new Promise((resolve) => setTimeout(resolve, 300));
      return contextOf([HOOKS_CHUNK]);
    });
    const { document, model, send } = await open(
      [call(["search_docs", { question: "hooks" }]), say("Oi.")],
      knowledge,
    );
    send("Quando roda o onRequest?");
    await expect.poll(() => searches).toBe(1);
    find(document, "#stop").click();
    await expect.poll(() => document.querySelectorAll(".turn .meta").length).toBe(1);
    send("Oi?");
    await expect.poll(() => document.querySelectorAll(".turn .meta").length).toBe(2);
    const sent = (model.calls[1] ?? []).slice(1).map((message) => message.type);
    expect(sent).toEqual(["human", "ai", "tool", "human"]);
  });

  it("anuncia o fim, nomeia as citações e deixa o código rolável pelo teclado", async () => {
    const turn = await ask("Use `onRequest` [1]:\n\n```js\napp.addHook('onRequest', fn);\n```");
    const document = turn.ownerDocument;
    // A pergunta é um título: dá para pular de turno em turno pelo leitor de tela.
    expect(turn.querySelector("h2.question")?.textContent).toBe("Quando roda o onRequest?");
    expect(turn.hasAttribute("aria-busy")).toBe(false);
    const cite = find(turn, "a.cite");
    expect(cite.getAttribute("aria-label")).toBe("fonte 1");
    expect(cite.getAttribute("aria-describedby")).toBe("new-tab");
    expect(find(turn, ".sources a").getAttribute("aria-describedby")).toBe("new-tab");
    expect(find(turn, "pre").tabIndex).toBe(0);
    await expect
      .poll(() => document.querySelector("#announce")?.textContent)
      .toBe("Resposta pronta: respondido com fontes.");
  });

  it("o foco passa ao Parar quando o Enviar some, e volta ao campo no fim", async () => {
    const { document } = await open(
      [say("Oi.")],
      new FakeKnowledge(() => contextOf([HOOKS_CHUNK])),
    );
    (find(document, "#input") as HTMLTextAreaElement).value = "Oi";
    const send = find(document, "#send");
    send.focus();
    send.click();
    expect(send.hidden).toBe(true);
    expect(document.activeElement?.id).toBe("stop");
    await expect.poll(() => document.querySelector(".turn .meta")).not.toBeNull();
    expect(document.activeElement?.id).toBe("input");
  });

  it("anuncia a interrupção e o erro", async () => {
    const knowledge = new FakeKnowledge(async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
      return contextOf([HOOKS_CHUNK]);
    });
    const { document, send } = await open(
      [call(["search_docs", { question: "hooks" }]), say("Oi.")],
      knowledge,
    );
    const announced = () => document.querySelector("#announce")?.textContent;
    send("Quando roda o onRequest?");
    await expect.poll(() => document.querySelector(".steps")?.textContent).toMatch(/consultando/);
    find(document, "#stop").click();
    await expect.poll(announced).toBe("Resposta interrompida.");

    // Pergunta maior que o limite: a API recusa e a página diz o porquê.
    send("x".repeat(10_000));
    await expect.poll(announced).toMatch(/^Não foi possível responder: /);
    expect(document.querySelector(".turn:last-child .answer.held")?.textContent).toMatch(
      /^Não foi possível responder: /,
    );
  });

  it("começa uma conversa nova, sem o histórico da anterior", async () => {
    const { document, model, send } = await open(
      [say("Oi."), say("Olá.")],
      new FakeKnowledge(() => contextOf([HOOKS_CHUNK])),
    );
    const restart = find(document, "#restart");
    expect(restart.hidden).toBe(true);
    send("Oi");
    await expect.poll(() => document.querySelector(".turn .meta")).not.toBeNull();
    restart.click();
    expect(document.querySelector(".turn")).toBeNull();
    expect(restart.hidden).toBe(true);
    send("Olá");
    await expect.poll(() => document.querySelector(".turn .meta")).not.toBeNull();
    expect((model.calls[1] ?? []).map((message) => message.type)).toEqual(["system", "human"]);
  });

  it("erro: diz o motivo em português, avisa do texto sem conferência e devolve a pergunta", async () => {
    const { document, send } = await open([say("Oi.")], new FakeKnowledge(() => contextOf([])));
    const input = find(document, "#input") as HTMLTextAreaElement;
    const window = document.defaultView as unknown as { fetch: unknown };
    const last = () => document.querySelector(".turn:last-child .held")?.textContent;

    send("x".repeat(2_001));
    await expect.poll(last).toBe(
      "Não foi possível responder: a pergunta passa do limite de 2000 caracteres",
    );
    expect(input.value).toHaveLength(2_001);

    // A conexão fecha sem o evento final: não pode ficar "pensando…" para sempre.
    window.fetch = () =>
      Promise.resolve(new Response('event: token\ndata: {"text":"Metade [1]"}\n\n'));
    send("Quando roda o onRequest?");
    await expect.poll(last).toBe("Não foi possível responder: a resposta foi cortada antes do fim");
    expect(document.querySelector(".turn:last-child .steps")).toBeNull();
    expect(document.querySelector(".turn:last-child .meta")?.textContent).toBe(
      "texto parcial, sem conferência das fontes",
    );
    expect(input.value).toBe("Quando roda o onRequest?");

    window.fetch = () => Promise.reject(new TypeError("Failed to fetch"));
    send("E agora?");
    await expect.poll(last).toBe("Não foi possível responder: sem conexão com o serviço");
  });

  it("resposta retida: explica, lista as fontes consultadas e devolve a pergunta", async () => {
    const turn = await ask("Funciona assim, pode confiar.");
    expect(turn.querySelector(".answer.held")?.textContent).toMatch(/foi retida/);
    expect(turn.textContent).not.toContain("pode confiar");
    expect(turn.querySelector(".consulted p")?.textContent).toBe(
      "Fontes consultadas, que a resposta não citou:",
    );
    expect(turn.querySelector<HTMLAnchorElement>(".consulted a")?.href).toBe(HOOKS_CHUNK.url);
    // Sem número: não são citações desta resposta.
    expect(turn.querySelector(".consulted li")?.textContent).toBe("Hooks › onRequest");
    const input = find(turn.ownerDocument, "#input") as HTMLTextAreaElement;
    await expect.poll(() => input.value).toBe("Quando roda o onRequest?");
  });
});
