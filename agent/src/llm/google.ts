/**
 * Gemini com tempo limite. O `ChatGoogleGenerativeAI` não tem essa opção, só repassa o sinal de
 * cancelamento no streaming, e nele termina calado quando o sinal aborta: a metade recebida
 * passaria por resposta inteira. Por isso toda chamada vai por streaming, com a conferência aqui.
 */
import type { CallbackManagerForLLMRun } from "@langchain/core/callbacks/manager";
import type { BaseMessage } from "@langchain/core/messages";
import type { ChatGenerationChunk } from "@langchain/core/outputs";
import { ChatGoogleGenerativeAI, type GoogleGenerativeAIChatInput } from "@langchain/google-genai";
import { anySignal } from "../abort.js";

type Options = ChatGoogleGenerativeAI["ParsedCallOptions"];

export class TimedGoogleModel extends ChatGoogleGenerativeAI {
  constructor(
    fields: GoogleGenerativeAIChatInput,
    private readonly timeoutMs: number,
  ) {
    super({ ...fields, streaming: true });
  }

  override async *_streamResponseChunks(
    messages: BaseMessage[],
    options: Options,
    runManager?: CallbackManagerForLLMRun,
  ): AsyncGenerator<ChatGenerationChunk> {
    const limit = this.limit(options);
    try {
      yield* super._streamResponseChunks(messages, limit.options, runManager);
      limit.check();
    } catch (error) {
      limit.check();
      throw error;
    } finally {
      limit.clear();
    }
  }

  /** O prazo cobre a chamada inteira, com as novas tentativas. */
  private limit(options: Options) {
    const timeout = new AbortController();
    const timer = setTimeout(() => { timeout.abort(); }, this.timeoutMs);
    return {
      options: { ...options, signal: anySignal(options.signal, timeout.signal) },
      check: () => {
        options.signal?.throwIfAborted();
        if (timeout.signal.aborted) throw new Error(`o modelo não respondeu em ${this.timeoutMs} ms`);
      },
      clear: () => { clearTimeout(timer); },
    };
  }
}
