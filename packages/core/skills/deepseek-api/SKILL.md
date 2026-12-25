---
name: deepseek-api
description: Help build/debug DeepSeek API usage (openai-compatible).
---

# deepseek-api

DeepSeek's HTTP API is OpenAI-Compatible. Use the same patterns; just
swap the base URL and key.

## When to invoke

- User asks "how do I call DeepSeek", "debug my chat completion call",
  "stream tool calls from DeepSeek", etc.

## Basics

- **Base URL**: `https://api.deepseek.com/v1`
- **Auth**: `Authorization: Bearer <DEEPSEEK_API_KEY>` (or set via env)
- **SDK**: any OpenAI-compatible SDK works; e.g. `openai` npm with
  `baseURL: 'https://api.deepseek.com/v1'`.

## Models

| Model             | Strengths                                       |
| ----------------- | ----------------------------------------------- |
| `deepseek-flash`  | Fast and cheap; tool use; takes images          |
| `deepseek-v4-pro` | Harder problems; costs three to four times more |

`deepseek-chat` and `deepseek-reasoner` were taken out of service on 2026-07-24.
They stood for Flash without and with thinking.

## Thinking

On unless switched off: `thinking: { type: 'disabled' }`. How long:
`reasoning_effort: 'low' | 'high' | 'max'` (default `high`). Thinking counts
towards `max_tokens` and is billed as output. `temperature` has no effect.

## Streaming

Pass `stream: true`. SSE chunks come back as `data: {...}\n\n`. Each
chunk has `choices[0].delta.content` for text deltas, and
`choices[0].delta.tool_calls[]` for partial tool calls.

A model that thinks ALSO emits `choices[0].delta.reasoning_content` —
the thinking trace. UI should render this in a collapsible panel.

## Tool calling

Standard OpenAI shape:

```js
const r = await client.chat.completions.create({
  model: 'deepseek-flash',
  messages: [...],
  tools: [{
    type: 'function',
    function: {
      name: 'Read',
      description: '...',
      parameters: { type: 'object', properties: {...}, required: [...] }
    }
  }],
  tool_choice: 'auto',
});
```

Response includes `choices[0].message.tool_calls[]` when the model
chose to call a tool. Loop: send back `role: 'tool'` messages with the
`tool_call_id`, get next assistant message, repeat until no tool calls.

## Pricing (read 2026-12-25; verify on the pricing page)

| Model           | Cached input | Other input | Output  |
| --------------- | ------------ | ----------- | ------- |
| deepseek-flash  | ¥0.02/M      | ¥1/M        | ¥4/M    |
| deepseek-v4-pro | ¥0.15/M      | ¥4.5/M      | ¥13.5/M |

Double on weekdays 9:00–12:00 and 14:00–18:00 in Beijing, except on Chinese
public holidays.

## Common pitfalls

- **`temperature: 1.0` makes tool calls flaky** — drop to 0.3 for tool use
  (without thinking).
- **Streaming + tool_use** — must accumulate tool args across chunks; the
  args field comes in pieces.
- **`reasoning_content` has to go back** — with `tools` in the request, every
  earlier assistant message must carry the `reasoning_content` it came with,
  next to `content` and `tool_calls`. Otherwise the API answers 400.
