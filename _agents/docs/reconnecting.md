# Reconnecting

What a stdio session does when the server behind it crashes, stops or is replaced, and what the client and the app see.

The bridge passes JSON-RPC messages unchanged, and reads the client's protocol era from its first message. When its server is gone it connects to the next one, and what carries over depends on the era. The client needs no code for either.

- **A 2025-era client** opens with `initialize`. The bridge repeats the client's `initialize`, its resource subscriptions and its log level on the next server. It then sends the client `list_changed` for each list whose changes the server announces, and an update for each subscribed resource, so that the client fetches again.
- **A 2026-07-28 client** opens with anything else. Each request carries the protocol version and the client's capabilities in its `_meta` envelope, which the bridge turns into headers, so there is no handshake to repeat. Open `subscriptions/listen` streams wait for the next server, without starting one, and are opened there again under the same request id. The client is not told what changed while the server was gone.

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

- Answer 401 to a wrong token, and 404 to an unknown `mcp-session-id` if it keeps sessions for 2025-era clients. Both tell the bridge that the server never took the message. Any other status is passed to the client as an error, and the bridge doesn't reconnect.
- Keep no state per connection that the next server can't rebuild: for a 2025-era client, more than `initialize`, subscriptions and the log level restore. The new server sees a new client.

## Bridging to a remote server

```json
{
  "mcpServers": {
    "counter": { "command": "counter", "args": ["--url", "https://mcp.example.com/mcp", "--key", "secret"] }
  }
}
```
