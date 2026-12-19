// A tiny OpenAI-compatible chat completions server for end-to-end tests.
// - The coding agent (any request without the reviewer system prompt) asks to
//   run AGENT_COMMAND once, then answers "done".
// - The reviewer (system prompt starts with the guardian template) answers
//   REVIEW_REPLY. Every reviewer request body is appended to REVIEW_LOG.
import { appendFileSync } from "node:fs";
import { createServer } from "node:http";

const port = Number(process.env.PORT ?? 0);
const reviewReply = process.env.REVIEW_REPLY ?? '{"outcome":"allow"}';
const agentCommand = process.env.AGENT_COMMAND ?? "echo hello";
const reviewLog = process.env.REVIEW_LOG;

function chunk(res, delta, finish = null) {
  res.write(`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 0, model: "fake", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
}

const server = createServer((req, res) => {
  let body = "";
  req.on("data", (d) => (body += d));
  req.on("end", () => {
    const request = JSON.parse(body || "{}");
    const messages = request.messages ?? [];
    const system = messages.filter((m) => m.role === "system" || m.role === "developer").map((m) => typeof m.content === "string" ? m.content : JSON.stringify(m.content)).join("\n");
    const isReviewer = system.includes("You are judging one planned coding-agent action");
    res.writeHead(200, { "content-type": "text/event-stream" });
    chunk(res, { role: "assistant" });
    if (isReviewer) {
      if (reviewLog) appendFileSync(reviewLog, JSON.stringify(request) + "\n");
      chunk(res, { content: reviewReply });
      chunk(res, {}, "stop");
    } else if (messages.at(-1)?.role === "tool") {
      chunk(res, { content: "done" });
      chunk(res, {}, "stop");
    } else {
      chunk(res, { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "bash", arguments: JSON.stringify({ command: agentCommand }) } }] });
      chunk(res, {}, "tool_calls");
    }
    res.write("data: [DONE]\n\n");
    res.end();
  });
});
server.listen(port, "127.0.0.1", () => console.log(server.address().port));
