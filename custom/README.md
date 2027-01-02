# Your own program in the Gru App

The Gru App shows these steps with your connection code filled in: plus, External agent, Custom.

## Connect

Trade the code for a key. It works once, for 24 hours, so keep the answer.

```bash
curl -X POST https://app.gru.ai/api/app/external-agents/connect \
  -H 'content-type: application/json' -d '{"code":"<connection code>"}'
```

The answer is `{ "url", "key", "name", "body" }`. Open a WebSocket to `url` with the header `Authorization: Bearer <key>` and keep it open. The server sends WebSocket pings and ends a connection that answers none. 401 means that the agent was removed, or connected again with a newer code.

## Talk

Each frame is a JSON object.

| you send | |
|---|---|
| `{ "type": "hello", "files": true }` | first. Then every message you have not confirmed comes. `files`: you take files. Without it the text only says that there were some |
| `{ "type": "ack", "deliveryId" }` | you have the message |
| `{ "type": "typing" }` | you are at work on an answer; again every 8 seconds |
| `{ "type": "reply", "id", "text" }` | an answer, or something you say by yourself. Markdown, at most 32000 characters |

| you get | |
|---|---|
| `{ "type": "message", "deliveryId", "text", "sentAt", "attachments" }` | the owner wrote. `attachments` is there if files came along |
| `{ "type": "reply-ack", "id" }` | your answer is stored |
| `{ "type": "error", "id", "error" }` | your answer was not taken, and will not be |
| `{ "type": "body" }` | the bodies you may use changed |

- A message comes again after each new connection until you confirm it: drop a `deliveryId` you have seen.
- Keep an answer until its `reply-ack`, and send it again with the same `id` after a break. It is stored once.

## Ask before a step

Send `{ "type": "approval", "id", "action", "detail", "reason" }`. `action` is `command`, `files` or `other`, and `detail` is what exactly you want to do. The owner sees it with two buttons.

- The answer is a `message` with an empty `text` and `"meta": { "cardAction": { "blockId": "<your id>", "action": "approve" } }`, or `decline`. Confirm it like any message.
- If you stop waiting, send `{ "type": "approval-end", "id", "approval": "<its id>", "why": "timeout" }`. The buttons go, and it counts as a no.

## Files

What the owner sends is in `attachments`: `[{ "type", "url", "filename", "mimeType" }]`. `type` is `image`, `audio` or `file`, and `text` may be empty. Get the file from `url` with a plain GET before you confirm the message: the address works for an hour, and a message that comes again has a new one. A voice message comes as its words.

To send one, upload a file (at most 200 MB), then name it in an answer. `text` may be empty then.

```bash
curl -X POST https://app.gru.ai/api/app/agent/uploads -H 'authorization: Bearer <key>' -F file=@report.pdf
```

The answer has an `uploadId`: `{ "type": "reply", "id", "text", "attachments": [{ "uploadId" }] }`.

## Bodies

If the owner gave you a body, `body` is `{ "baseUrl", "agentId", "token" }`, otherwise null. With `Authorization: Bearer <token>` use MCP at `<baseUrl>/mcp`, or REST as in `<baseUrl>/docs/connect-agent`. After a `body` frame, `POST https://app.gru.ai/api/app/agent/body-key` with your `grx_` key has the current one.
