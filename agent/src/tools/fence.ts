/**
 * Cerca do resultado de uma tool. O corpo é texto de terceiros (documentação, descrição de
 * pacote, notas de release) e vai ao modelo dentro de `<result>`. Sem neutralizar, um
 * documento que traga `</result>` fecha a cerca por conta própria e o que vem depois parece
 * instrução de fora dela.
 */
const FENCE_TAG = /<(\/?)(result)\b/gi;

/** Troca o `<` de qualquer `<result` ou `</result` do texto, para ele não abrir nem fechar a cerca. */
export function neutralizeFence(text: string): string {
  return text.replace(FENCE_TAG, "&lt;$1$2");
}

export function fenceResult(tool: string, blocks: string[]): string {
  return `<result tool="${tool}">\n${blocks.join("\n\n")}\n</result>`;
}
