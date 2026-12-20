# pi-auto-review

Codex-style auto review for the [Pi](https://github.com/earendil-works/pi) coding agent.

When [`@gotgenes/pi-permission-system`](https://github.com/gotgenes/pi-packages/tree/main/packages/pi-permission-system) is about to prompt you about an action (a rule landed on `ask`), this extension first sends the action to a reviewer model along with the conversation. The reviewer scores the action's risk and how clearly you authorized it, the way Codex's "guardian" auto review does, and then either:

- **allows** it, so the action runs without prompting you,
- **denies** it, and the agent sees the reviewer's reason and is told not to work around it, or
- **defers** to you when anything goes wrong (no model, no key, a timeout, an unparseable reply). A broken reviewer means more prompts, never silent approvals.

It plugs in as an [authorizer chain link](https://github.com/gotgenes/pi-packages/blob/main/packages/pi-permission-system/docs/configuration.md#authorizer-chain--case-by-case-decision-links) named `auto-review`.

## How a review works

1. pi-permission-system's deterministic rules decide `allow`, `deny` or `ask`. Only `ask` reaches the reviewer.
2. The reviewer gets a system prompt adapted from Codex's guardian policy ([`prompts/`](prompts/)) and one user message with:
   - the project instructions (`AGENTS.md` and other context files), marked as trusted,
   - the transcript: user messages are trusted, while assistant text, tool calls, tool results and summaries are untrusted evidence. All user messages are kept, other entries are kept newest first within `maxTranscriptChars`, and anything dropped is marked `<truncated ... />`,
   - the planned action as JSON: the tool, its full arguments, the working directory, and which permission surface asked.
3. The reviewer answers with JSON: `risk_level` (low, medium, high, critical), `user_authorization` (unknown, low, medium, high), `outcome` (allow or deny) and a `rationale`.
4. Code applies Codex's default thresholds on top of the model's answer, and can only make it stricter: `critical` always denies, and `high` denies unless authorization is at least `medium`.

The reviewer has no tools. Unlike Codex's reviewer, it cannot run read-only commands to check local state, so it decides from the transcript alone and is told to lean conservative when context is missing.

Two limits come from pi-permission-system's design, on purpose:

- A link's `allow` on the `path` and `external_directory` surfaces is downgraded to `defer`, so those asks still come to you (unless pi-permission-system's "nothing on disk" exception applies). The reviewer can still deny them.
- A subagent's asks are reviewed in the parent session, using the parent's transcript.

## Install

```bash
pi install npm:@gotgenes/pi-permission-system
pi install git:github.com/TargetLocked/pi-auto-review
```

## Configure

1. Configure the reviewer at `~/.pi/agent/extensions/pi-auto-review/config.json`:

   ```jsonc
   {
     // <provider>/<model id>, any model Pi can call. Free OpenRouter models work.
     "model": "openrouter/google/gemma-4-31b-it:free"
   }
   ```

   The provider needs credentials in Pi as usual (for OpenRouter, `OPENROUTER_API_KEY` or `pi auth`).

2. Turn the link on in pi-permission-system's config, `~/.pi/agent/extensions/pi-permission-system/config.json`:

   ```jsonc
   {
     "authorizerChain": ["auto-review"],
     "permission": {
       "*": "allow",
       "bash": { "*": "ask" }
     }
   }
   ```

   Nothing is reviewed until `auto-review` is in `authorizerChain`, and the extension does nothing until a `model` is configured.

### Options

| Field | Default | Meaning |
| --- | --- | --- |
| `model` | (required) | `<provider>/<model id>` of the reviewer. |
| `timeoutMs` | `60000` | Abort the review and defer to you after this long. |
| `maxTranscriptChars` | `60000` | Character budget for the transcript. |
| `maxRetries` | `2` | Retries of a transient reviewer failure (429 rate limit, 5xx, network error), with backoff and the provider's `Retry-After`, all within `timeoutMs`. Free models are often rate limited. |
| `policyFile` | bundled [`prompts/policy.md`](prompts/policy.md) | A Markdown file that replaces the security policy section. Relative paths resolve against the config file's scope. |
| `extraPolicy` | none | Text appended after the security policy, for example trusted destinations or extra deny rules. |
| `debug` | `false` | Write the reviewer's raw reply to pi-permission-system's debug log. |

A project can override these in `<project>/.pi/extensions/pi-auto-review/config.json`, which is read only when Pi trusts the project.

### Changing the prompt

The prompt lives in [`prompts/`](prompts/):

- `policy_template.md` holds the evidence rules, scoring definitions and outcome policy. `{{ tenant_policy_config }}` and `{{ extra_policy }}` are filled in from the config.
- `policy.md` is the default security policy (data exfiltration, credential probing, persistent security weakening, destructive actions). Replace it per user or project with `policyFile`.
- `output_contract.md` is the required JSON answer format.

## Observability

Every review writes an `auto_review.decision` entry to pi-permission-system's review log (`~/.pi/agent/extensions/pi-permission-system/logs/pi-permission-system-permission-review.jsonl`), with the verdict, risk level, authorization level, rationale and latency, or the reason it deferred (`model-unresolved`, `auth-failed`, `timeout`, `call-failed`, `model-error`, `unparseable-reply`, and so on). With `debug` on, `auto_review.model_reply` in the debug log holds the raw reply.

## Development

```bash
npm install
npm test        # unit tests
npm run check   # typecheck
npm run e2e     # real pi CLI + pi-permission-system + this extension, against a fake local model
npm run e2e:install  # the same, against a copy installed like `pi install git:...` (no dev dependencies)
```

`test/e2e/run.sh '<reviewer reply JSON>' '<agent command>'` runs one scenario and prints whether the command ran and what the review log recorded.

## License

GPL-3.0. The prompts are adapted from [OpenAI Codex](https://github.com/openai/codex) (Apache-2.0); see [`prompts/NOTICE`](prompts/NOTICE).
