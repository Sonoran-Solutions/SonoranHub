# Claude custom connector

Sonoran Hub can act as a remote MCP server, so Claude (claude.ai, the Claude apps and Claude Duet)
can read, create and change your projects and tickets. You add it in Claude as a **custom
connector**.

The connector is **off by default**. It turns on only when `SONORAN_CONNECTOR_PUBLIC_URL` is set.

## What Claude can do through it

| Tool                 | Effect                                                         |
| -------------------- | -------------------------------------------------------------- |
| `list_projects`      | List projects with status, ticket counts and GitHub attention  |
| `get_project`        | One project with repositories and ticket counts                |
| `create_project`     | Create a project                                               |
| `update_project`     | Change a project's name, description, status, repositories…   |
| `list_tickets`       | Tickets in a project, filtered by status/priority/label/query  |
| `get_ticket`         | One ticket by UUID or key (e.g. `HUB-12`) with comments, links |
| `create_ticket`      | Create a ticket                                                |
| `update_ticket`      | Change status, priority, labels, blocked state, description…  |
| `add_ticket_comment` | Comment on a ticket (labeled as written by Claude)             |
| `link_tickets`       | Link two tickets (`blocks` or `relates_to`)                    |
| `list_runs`          | Recent agent runs                                              |
| `get_capacity`       | Latest AI provider capacity                                    |
| `list_machines`      | Connected machines and telemetry (read-only)                   |

Deliberately **not** exposed: deleting projects, tickets, comments or links; machine actions;
password, session and account routes; Linear import commits. Those stay in the dashboard.

## How it works

```text
Claude (Anthropic cloud)
  -> https://<host>.<tailnet>.ts.net:8443   (Tailscale Funnel, public, 3 paths only)
       /.well-known/oauth-*   discovery metadata
       /oauth/*               register / authorize / token / revoke
       /mcp                   MCP over Streamable HTTP (stateless JSON)
  -> 127.0.0.1:3080 hub container
```

- **Transport:** stateless Streamable HTTP. Each `POST /mcp` is one JSON-RPC message with a JSON
  response; there is no SSE stream or server session.
- **Auth:** OAuth 2.1 with PKCE (S256) and dynamic client registration for public clients. The
  consent page asks for your Hub owner username and password. Access tokens last 1 hour; refresh
  tokens last 30 days and rotate on every use. Replaying an old refresh token revokes that whole
  grant. Only token hashes are stored.
- **Redirect allowlist:** clients may only register Claude's callback URLs
  (`https://claude.ai/api/mcp/auth_callback`, `https://claude.com/api/mcp/auth_callback`), so a
  stranger can't register their own app against your Hub. Override with
  `SONORAN_CONNECTOR_REDIRECT_URIS` if Claude's callback ever changes.
- **Separate rate limits:** the consent form has its own, stricter login limits (5 per IP, 10 overall
  per 15 minutes), so someone hammering the public form can't lock you out of the dashboard.
- **Kill switches:** `POST /api/connector/revoke-all` (signed-in dashboard session) revokes every
  connector token, and changing your owner password does the same. `GET /api/connector/grants`
  lists active grants.

## Why Funnel, and why port 8443

The Hub normally lives only on your tailnet. Claude connects from Anthropic's servers, which are
not on your tailnet, so the connector paths need a public HTTPS address. Tailscale Funnel can
publish **specific paths on a separate port** while the dashboard on port 443 stays private.
Funnel only allows ports 443, 8443 and 10000; this guide uses 8443.

Cloudflare Tunnel with path rules works too if you prefer it; the requirement is the same: publish
only `/mcp`, `/oauth/` and `/.well-known/`.

## Setup

### 1. Allow Funnel on the host

In the Tailscale admin console, make sure your tailnet policy grants the `funnel` node attribute
to the Hub host, and that HTTPS certificates are enabled. `tailscale funnel status` should run
without a permission error.

### 2. Publish only the connector paths

```bash
tailscale funnel --bg --https=8443 --set-path=/mcp http://127.0.0.1:3080/mcp
tailscale funnel --bg --https=8443 --set-path=/oauth http://127.0.0.1:3080/oauth
tailscale funnel --bg --https=8443 --set-path=/.well-known http://127.0.0.1:3080/.well-known
tailscale funnel status
```

Use your `HUB_PORT` if it isn't 3080. Leave your existing private `tailscale serve` on 443 as it is.

### 3. Turn the connector on

In `.env.prod`:

```dotenv
SONORAN_CONNECTOR_PUBLIC_URL=https://<host>.<tailnet>.ts.net:8443
```

Then rebuild and restart (this also applies migration `010_claude_connector.sql`):

```bash
docker compose -f docker-compose.prod.yml --env-file .env.prod up -d --build
docker compose -f docker-compose.prod.yml --env-file .env.prod logs hub | grep connector.enabled
```

### 4. Check it from outside your tailnet

From a phone on cellular, or any machine **off** the tailnet:

```bash
curl https://<host>.<tailnet>.ts.net:8443/.well-known/oauth-authorization-server   # JSON metadata
curl -i -X POST https://<host>.<tailnet>.ts.net:8443/mcp                         # 401 + WWW-Authenticate
curl -i https://<host>.<tailnet>.ts.net:8443/api/projects                        # must NOT reach the Hub
curl -i https://<host>.<tailnet>.ts.net/                                         # must NOT be reachable
```

If either of the last two returns Hub content, stop and fix the Funnel config before going further.

### 5. Add it in Claude

In Claude, open **Settings → Connectors → Add custom connector**, name it `Sonoran Hub`, and use:

```text
https://<host>.<tailnet>.ts.net:8443/mcp
```

Leave the OAuth client fields empty; Claude registers itself. Claude opens the Hub consent page;
sign in with your Hub owner username and password and you're connected.

## Turning it off

1. Remove the connector in Claude's settings.
2. `POST /api/connector/revoke-all` from a signed-in dashboard session, or change your password.
3. `tailscale funnel --https=8443 off`
4. Clear `SONORAN_CONNECTOR_PUBLIC_URL` and restart the hub.
