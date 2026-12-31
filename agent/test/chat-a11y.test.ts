/**
 * Acessibilidade da página de chat, conferida no próprio arquivo servido: estrutura,
 * nomes acessíveis, regiões vivas e o contraste das cores dos dois temas (WCAG 2.1 AA).
 * O comportamento com a API de verdade fica em chat-page.test.ts.
 */
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { describe, expect, it } from "vitest";

const HTML = readFileSync(new URL("../src/server/chat.html", import.meta.url), "utf8");
const CSS = /<style>([\s\S]*?)<\/style>/.exec(HTML)?.[1] ?? "";
// Sem scripts: aqui interessa o documento como chega ao navegador.
const { document } = new JSDOM(HTML).window;

function find(selector: string): HTMLElement {
  const found = document.querySelector<HTMLElement>(selector);
  if (!found) throw new Error(`a página não tem ${selector}`);
  return found;
}

/** Nome acessível simplificado: aria-label, aria-labelledby, label[for] ou o texto. */
function accessibleName(node: HTMLElement): string {
  const label = node.getAttribute("aria-label");
  if (label) return label.trim();
  const by = node.getAttribute("aria-labelledby");
  if (by) return by.split(/\s+/).map((id) => document.getElementById(id)?.textContent ?? "").join(" ").trim();
  if (node.id) {
    const forIt = document.querySelector(`label[for="${node.id}"]`);
    if (forIt?.textContent.trim()) return forIt.textContent.trim();
  }
  return node.textContent.trim();
}

// --- contraste ---------------------------------------------------------------------------

type Theme = Record<string, string>;

function variables(block: string): Theme {
  const theme: Theme = {};
  for (const [, name, value] of block.matchAll(/--([\w-]+):\s*(#[0-9a-fA-F]{6})\s*;/g)) {
    if (name && value) theme[name] = value.toLowerCase();
  }
  return theme;
}

function themes(): { light: Theme; dark: Theme } {
  const light = /:root\s*{([^}]*)}/.exec(CSS)?.[1] ?? "";
  const dark = /prefers-color-scheme:\s*dark\)\s*{\s*:root\s*{([^}]*)}/.exec(CSS)?.[1] ?? "";
  // O escuro só troca o que declara; o resto herda do claro.
  return { light: variables(light), dark: { ...variables(light), ...variables(dark) } };
}

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const channel = parseInt(hex.slice(i, i + 2), 16) / 255;
    return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (high + 0.05) / (low + 0.05);
}

describe("razão de contraste (WCAG)", () => {
  it("bate com os valores de referência", () => {
    expect(contrast("#000000", "#ffffff")).toBeCloseTo(21, 5);
    expect(contrast("#ffffff", "#ffffff")).toBeCloseTo(1, 5);
    // #767676 sobre branco é o cinza mais claro que ainda passa em 4,5:1.
    expect(contrast("#767676", "#ffffff")).toBeGreaterThanOrEqual(4.5);
    expect(contrast("#777777", "#ffffff")).toBeLessThan(4.5);
  });
});

describe.each(["light", "dark"] as const)("cores do tema %s", (name) => {
  const theme = themes()[name];
  const color = (variable: string): string => {
    const value = theme[variable];
    if (!value) throw new Error(`o tema ${name} não define --${variable}`);
    return value;
  };

  // Texto comum: 4,5:1 (1.4.3). Todo texto da página tem menos de 24 px.
  it.each([
    ["ink", "bg"],
    ["ink", "surface"],
    ["muted", "bg"],
    ["muted", "surface"],
    ["accent", "bg"],
    ["accent", "surface"],
    ["accent-ink", "accent"],
    ["warn", "warn-bg"],
  ])("texto --%s sobre --%s passa de 4,5:1", (fg, bg) => {
    expect(contrast(color(fg), color(bg))).toBeGreaterThanOrEqual(4.5);
  });

  // Componentes e foco: 3:1 (1.4.11). A borda do campo separa-o do fundo da página.
  it.each([
    ["control", "bg"],
    ["control", "surface"],
    ["accent", "bg"],
    ["accent", "surface"],
  ])("contorno --%s sobre --%s passa de 3:1", (fg, bg) => {
    expect(contrast(color(fg), color(bg))).toBeGreaterThanOrEqual(3);
  });
});

// --- estrutura ---------------------------------------------------------------------------

describe("estrutura da página", () => {
  it("declara o idioma, o título e não trava o zoom", () => {
    expect(document.documentElement.lang).toBe("pt-BR");
    expect(document.title.trim()).not.toBe("");
    const viewport = find('meta[name="viewport"]').getAttribute("content") ?? "";
    expect(viewport).not.toMatch(/user-scalable\s*=\s*(no|0)|maximum-scale/);
  });

  it("tem um único h1 e as regiões nomeadas", () => {
    expect(document.querySelectorAll("h1")).toHaveLength(1);
    expect(document.querySelectorAll("main")).toHaveLength(1);
    // Formulário e section só viram região com nome acessível.
    expect(accessibleName(find("form"))).toBe("Enviar pergunta");
    expect(accessibleName(find("#log"))).toBe("Conversa");
    expect(accessibleName(find("#examples"))).toBe("Perguntas de exemplo");
  });

  it("abre com um link para pular direto ao campo da pergunta", () => {
    const first = document.body.querySelector("a, button, textarea, input, select");
    expect(first?.classList.contains("skip-link")).toBe(true);
    const target = first?.getAttribute("href") ?? "";
    expect(target).toBe("#input");
    expect(document.querySelector(target)?.tagName).toBe("TEXTAREA");
    expect(CSS).toMatch(/\.skip-link:focus\s*{[^}]*top:\s*12px/);
  });

  it("dá rótulo de verdade ao campo, não só o placeholder", () => {
    const input = find("#input");
    const label = find('label[for="input"]');
    expect(label.textContent.trim()).toBe("Sua pergunta");
    expect(accessibleName(input)).toBe("Sua pergunta");
  });

  it("todo botão tem nome e tipo", () => {
    const buttons = [...document.querySelectorAll<HTMLButtonElement>("button")];
    expect(buttons.length).toBeGreaterThan(0);
    for (const button of buttons) {
      expect(accessibleName(button), button.outerHTML).not.toBe("");
      expect(button.getAttribute("type"), button.outerHTML).toMatch(/^(button|submit)$/);
    }
  });

  it("avisa o leitor de tela sem repetir o texto que chega aos pedaços", () => {
    expect(find("#status").getAttribute("role")).toBe("status");
    const announce = find("#announce");
    expect(announce.getAttribute("aria-live")).toBe("polite");
    expect(announce.getAttribute("aria-atomic")).toBe("true");
    expect(announce.classList.contains("sr-only")).toBe(true);
    // A conversa é redesenhada a cada token: região viva aqui leria tudo de novo.
    expect(find("#log").hasAttribute("aria-live")).toBe(false);
    expect(find("#new-tab").textContent).toBe("abre em nova aba");
  });
});

describe("estilos de acessibilidade", () => {
  it("mostra o foco do teclado em tudo que recebe foco", () => {
    const rule = /([^{}]*):focus-visible[^{]*{([^}]*)}/.exec(CSS);
    const selectors = rule?.[0].split("{")[0] ?? "";
    for (const tag of ["textarea", "button", "a", "summary", "pre"]) {
      expect(selectors).toContain(`${tag}:focus-visible`);
    }
    expect(rule?.[2]).toMatch(/outline:\s*2px solid var\(--accent\)/);
  });

  it("sublinha a citação, que só pela cor não se distingue do texto", () => {
    expect(CSS).toMatch(/\.answer a\.cite\s*{[^}]*text-decoration:\s*underline/);
  });

  it("usa a borda de controle no campo e nos botões claros", () => {
    expect(CSS).toMatch(/textarea\s*{[^}]*border:\s*1px solid var\(--control\)/);
    expect(CSS).toMatch(/\.plain\s*{[^}]*border:\s*1px solid var\(--control\)/);
    expect(CSS).toMatch(/\.examples button\s*{[^}]*border:\s*1px solid var\(--control\)/);
    expect(CSS).toMatch(/::placeholder\s*{[^}]*color:\s*var\(--muted\)/);
  });

  it("respeita quem pede menos movimento", () => {
    expect(CSS).toMatch(/@media \(prefers-reduced-motion: reduce\)/);
    expect(HTML).toContain('matchMedia?.("(prefers-reduced-motion: reduce)")');
  });

  it("quebra a palavra longa da pergunta, para a página não rolar para o lado", () => {
    expect(/\.question \{[^}]*overflow-wrap: anywhere/.test(HTML)).toBe(true);
  });
});
