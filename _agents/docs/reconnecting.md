# Reconnecting

What a stdio session does when the server behind it crashes, stops or is replaced, and what the client and the app see.

The bridge passes JSON-RPC messages unchanged. When its server is gone it connects to the next one and repeats the client's `initialize`, its resource subscriptions and its log level. It then sends the client `list_changed` for each list whose changes the server announces, and an update for each subscribed resource, so that the client fetches again. The client needs no code for it.

| Message under way | What the client gets |
| --- | --- |
| A tool call the server may have taken | Error -32000, "may or may not have taken effect". It is never sent again |
| A tool call the server refused before reading (connection refused, 401, 404) | The answer of the next server |
| Any other request | The answer of the next server; sent again at most `maxResends` times |
| A request of the server's, unanswered | `notifications/cancelled` |

A client that gets the -32000 error should check whether the call took effect before it tries again.

## When it notices

- **Local daemon:** when a send fails, and by reading the state file every `watchIntervalMs`. An idle bridge follows a daemon that someone else started, but starts none, so `daemon stop` stays stopped until a session sends a request.
- **`--url`:** only when a send fails. A server lost while a request is under way isn't noticed until the next send, and the request waits until then.

## What the app must do

- Answer 401 to a wrong token and 404 to an unknown `mcp-session-id`. Both tell the bridge that the server never took the message. Any other status is passed to the client as an error, and the bridge doesn't reconnect.
- Keep no state in a session that `initialize`, subscriptions and the log level don't restore. The new server sees a new session.

## Bridging to a remote server

```json
{
  "mcpServers": {
    "counter": { "command": "counter", "args": ["--url", "https://mcp.example.com/mcp", "--key", "secret"] }
  }
}
```
