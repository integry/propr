/**
 * A runner channel over a pair of byte streams carrying one JSON message per
 * line, e.g. the runner's stdin and stdout when an instance starts it as a
 * child process (locally or through `ssh`).
 */
import type { Readable, Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { isInstanceToRunnerMessage, type RunnerSideChannel } from "@propr/shared";

export function createStreamRunnerChannel(input: Readable, output: Writable): RunnerSideChannel {
  const messageListeners: Array<Parameters<RunnerSideChannel["onMessage"]>[0]> = [];
  const closeListeners: Array<(reason: string) => void> = [];
  let closed = false;
  let pending = "";
  // Decodes across chunk boundaries: a UTF-8 sequence split between two chunks is kept until it is whole.
  const decoder = new StringDecoder("utf8");

  const shut = (reason: string) => {
    if (closed) return;
    closed = true;
    input.off("data", onData);
    for (const listener of closeListeners) listener(reason);
  };
  const onData = (chunk: Buffer | string) => {
    pending += typeof chunk === "string" ? chunk : decoder.write(chunk);
    let newline = pending.indexOf("\n");
    while (newline >= 0) {
      const line = pending.slice(0, newline).trim();
      pending = pending.slice(newline + 1);
      newline = pending.indexOf("\n");
      if (!line) continue;
      let message: unknown;
      try { message = JSON.parse(line); } catch { continue; }
      if (isInstanceToRunnerMessage(message)) for (const listener of messageListeners) listener(message);
    }
  };
  input.on("data", onData);
  input.on("end", () => shut("input ended"));
  input.on("error", (error: Error) => shut(error.message));
  output.on("error", (error: Error) => shut(error.message));

  return {
    get closed() { return closed; },
    send(message) {
      if (!closed) output.write(`${JSON.stringify(message)}\n`);
    },
    onMessage(listener) { messageListeners.push(listener); },
    onClose(listener) { closeListeners.push(listener); },
    close(reason = "closed") { shut(reason); },
  };
}
