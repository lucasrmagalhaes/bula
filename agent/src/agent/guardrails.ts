/**
 * Guardrail de saída, em código. O modelo redige; quem decide se a resposta sai é isto.
 *
 * Regras:
 * 1. Resposta com citação válida sai, sem as citações que apontam para fonte inexistente.
 * 2. Houve consulta e nenhuma fonte voltou: sai a mensagem fixa de "não encontrei"
 *    (ou a de falha, se alguma tool falhou). O texto do modelo é descartado.
 * 3. Houve fontes e a resposta não cita nenhuma, ou só cita dentro de código: fica retida.
 * 4. Sem consulta nenhuma, só passa resposta curta (saudação, pedido de esclarecimento,
 *    aviso de que a pergunta está fora do escopo).
 *    Texto longo sem fonte é o modelo respondendo de memória, e fica retido.
 */
export type Outcome =
  | "answered"
  | "direct"
  | "not_found"
  | "tool_error"
  | "blocked"
  | "refused"
  | "step_limit";

export interface Source {
  n: number;
  kind: "docs" | "npm" | "github";
  title: string;
  url: string;
  /** Identidade do conteúdo, para não numerar duas vezes o mesmo trecho. */
  key: string;
}

export interface Verdict {
  outcome: Outcome;
  answer: string;
  citations: Source[];
}

export const MESSAGES = {
  not_found:
    "Não encontrei isso na documentação indexada nem nas fontes consultadas, então prefiro não responder de memória.",
  tool_error:
    "Não consegui consultar as fontes agora: a busca na documentação ou uma API externa falhou. Tente de novo em instantes.",
  blocked:
    "A resposta não disse de qual fonte tirou cada coisa, então foi retida. Tente de novo ou reformule a pergunta; as fontes consultadas estão listadas para você conferir.",
  blocked_in_code:
    "A resposta só indicou a fonte dentro do código, onde ela não vira link nem é conferida, então foi retida. Tente de novo; as fontes consultadas estão listadas para você conferir.",
  blocked_no_lookup:
    "Só respondo com base em fontes consultadas, e esta resposta não usou nenhuma, então foi retida. Pergunte sobre a documentação indexada ou sobre um pacote no npm ou no GitHub.",
  refused: "O modelo recusou este pedido.",
  step_limit:
    "Parei antes de concluir: a pergunta pediu mais consultas do que o limite de passos permite. Tente dividi-la em perguntas menores.",
} as const;

/** Acima disto, resposta sem consulta e sem fonte não passa. */
export const DIRECT_ANSWER_MAX_CHARS = 400;

/**
 * Bloco de código, código em linha ou citação. O código entra só para ser pulado: `lista[1]`
 * é índice, e não fonte. O bloco é reconhecido como na página de chat.
 */
const CODE_OR_CITATION = /(```[^\n`]*\n[\s\S]*?(?:```|$)|`[^`\n]+`)|[ \t]*\[(\d{1,4})\]/g;

/** Número de fonte num comentário de código, como `// [1]`: citação escrita no lugar errado. */
const CITATION_IN_COMMENT = /(?:\/\/|#|\/\*|<!--|--).{0,300}\[(\d{1,4})\]/g;

export interface JudgeInput {
  text: string;
  sources: Source[];
  /** Quantas fontes já existiam quando o turno começou. */
  turnSourceStart: number;
  /** Quantas fontes as consultas deste turno devolveram, contando as que já tinham número. */
  consulted?: number;
  toolCalls: number;
  toolErrors: number;
}

export function judge(input: JudgeInput): Verdict {
  const known = new Map(input.sources.map((source) => [source.n, source]));
  const cited = new Set<number>();
  const inComment = new Set<number>();
  const text = input.text
    .replace(CODE_OR_CITATION, (match, code: string | undefined, digits: string) => {
      if (code !== undefined) {
        for (const [, number] of code.matchAll(CITATION_IN_COMMENT)) {
          if (known.has(Number(number))) inComment.add(Number(number));
        }
        return match;
      }
      const n = Number(digits);
      // Leva junto o espaço de antes, para não sobrar " ." no lugar da citação.
      if (!known.has(n)) return "";
      cited.add(n);
      return match;
    })
    .trim();

  if (cited.size > 0) {
    const citations = [...cited]
      .sort((a, b) => a - b)
      .flatMap((n) => known.get(n) ?? []);
    return { outcome: "answered", answer: text, citations };
  }

  if (input.toolCalls > 0) {
    const foundThisTurn =
      input.sources.length > input.turnSourceStart || (input.consulted ?? 0) > 0;
    if (foundThisTurn && inComment.size > 0) {
      return { outcome: "blocked", answer: MESSAGES.blocked_in_code, citations: [] };
    }
    if (foundThisTurn) return fixed("blocked");
    return fixed(input.toolErrors > 0 ? "tool_error" : "not_found");
  }

  if (text.length > 0 && text.length <= DIRECT_ANSWER_MAX_CHARS) {
    return { outcome: "direct", answer: text, citations: [] };
  }
  return { outcome: "blocked", answer: MESSAGES.blocked_no_lookup, citations: [] };
}

export function fixed(outcome: Exclude<keyof typeof MESSAGES, "blocked_no_lookup" | "blocked_in_code">): Verdict {
  return { outcome, answer: MESSAGES[outcome], citations: [] };
}
