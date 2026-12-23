/**
 * Perguntas da avaliação da resposta final.
 *
 * As respondíveis saem do conjunto ouro da busca (`knowledge/eval/golden.jsonl`). As que
 * existem em dois idiomas entram uma vez só, alternando português e inglês.
 */
import { readFileSync } from "node:fs";

export interface AnswerCase {
  id: string;
  question: string;
  /** Trechos de URL dos documentos em que a resposta está. Vazio: o índice não tem a resposta. */
  expect: string[];
}

/** Assuntos de outras bibliotecas ou opções que não existem. O certo é dizer que não encontrou. */
const ABSENT: AnswerCase[] = [
  { id: "absent-mongoose", question: "Como defino um virtual num schema do Mongoose?", expect: [] },
  { id: "absent-express", question: "How do I mount a sub-app in Express with app.use?", expect: [] },
  { id: "absent-nest", question: "Como crio um guard de autenticação no NestJS?", expect: [] },
  { id: "absent-option", question: "O que faz a opção autoRetryRequests do Fastify?", expect: [] },
  { id: "absent-zod-api", question: "How do I use z.graphql() to generate a GraphQL type?", expect: [] },
  { id: "absent-kafka", question: "How do I consume a Kafka topic with Fastify's built-in consumer?", expect: [] },
];

export function pickGolden(jsonl: string): AnswerCase[] {
  const cases = jsonl
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line) as AnswerCase);
  const groups = new Map<string, AnswerCase[]>();
  for (const item of cases) {
    const base = item.id.replace(/-(en|pt)$/, "");
    groups.set(base, [...(groups.get(base) ?? []), item]);
  }
  // Nome solto ("z.registry") não é pergunta: mede a busca, não a resposta.
  return [...groups.values()]
    .flatMap((group, index) => group[index % group.length] ?? [])
    .filter((item) => item.question.includes(" "))
    .map(({ id, question, expect }) => ({ id, question, expect }));
}

export function loadCases(): AnswerCase[] {
  const golden = new URL("../../../knowledge/eval/golden.jsonl", import.meta.url);
  return [...pickGolden(readFileSync(golden, "utf8")), ...ABSENT];
}
