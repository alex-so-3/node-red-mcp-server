# node-red-mcp-server

A [Model Context Protocol](https://modelcontextprotocol.io) (MCP) server for [Node-RED](https://nodered.org). It lets an MCP client (Claude Code, Claude Desktop, Cursor, …) browse, edit, deploy and debug your Node-RED flows by talking to the Node-RED [Admin REST API](https://nodered.org/docs/api/admin/) and the editor `/comms` WebSocket.

## Features

- **Navigate** flows and nodes without dumping the whole config into context (compact field selection, per-flow filtering).
- **Edit** flows, individual nodes, and groups — each change deploys immediately.
- **Debug** live by tailing the editor's debug/status WebSocket and triggering inject nodes.
- **Inspect** installed nodes, runtime settings and context variables.
- Token auth with automatic refresh, or unauthenticated for an open instance.

## Requirements

- Node.js ≥ 18 (uses the global `fetch`).
- A reachable Node-RED instance with the Admin API enabled.

## Installation

```bash
git clone https://github.com/alex-so-3/node-red-mcp-server.git
cd node-red-mcp-server
npm install
```

## Configuration

The server is configured entirely through environment variables:

| Variable           | Required | Default                 | Description                                                        |
| ------------------ | -------- | ----------------------- | ------------------------------------------------------------------ |
| `NODERED_URL`      | no       | `http://localhost:1880` | Base URL of your Node-RED instance.                                |
| `NODERED_USERNAME` | no\*     | —                       | Admin username. Omit both username and password for open instances.|
| `NODERED_PASSWORD` | no\*     | —                       | Admin password.                                                    |

\* If your Node-RED has `adminAuth` enabled, both `NODERED_USERNAME` and `NODERED_PASSWORD` are required. The server obtains a bearer token via the `node-red-admin` password grant and transparently refreshes it on `401`.

## Usage with an MCP client

### Claude Code

```bash
claude mcp add nodered \
  -e NODERED_URL=http://localhost:1880 \
  -e NODERED_USERNAME=admin \
  -e NODERED_PASSWORD=secret \
  -- node /absolute/path/to/node-red-mcp-server/index.js
```

### Claude Desktop / generic config

Add to your client's MCP server config (e.g. `claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "nodered": {
      "command": "node",
      "args": ["/absolute/path/to/node-red-mcp-server/index.js"],
      "env": {
        "NODERED_URL": "http://localhost:1880",
        "NODERED_USERNAME": "admin",
        "NODERED_PASSWORD": "secret"
      }
    }
  }
}
```

## Tools

### Navigation
| Tool | Description |
| --- | --- |
| `list_flows` | List all flow tabs (id, label, status) — lightweight, no nodes. |
| `get_flow` | Get a flow tab and all its nodes by tab ID. |
| `search_nodes` | Search/list nodes by flow, type, name or property. Returns compact fields by default; `fields=full` or a CSV for more. |
| `get_node` | Get the full definition of a single node by ID. |

### Editing (deploys immediately)
| Tool | Description |
| --- | --- |
| `create_flow` | Create a new flow tab with nodes. |
| `update_flow` | Replace all nodes in an existing flow tab. |
| `add_nodes` | Append new nodes to a flow without resending the existing ones (safe additive alternative to `update_flow`). |
| `update_node` | Patch a single node (fetch → merge changes → redeploy). |
| `delete_node` | Delete a single node from a flow. |
| `delete_flow` | Delete a flow tab. |
| `set_group_disabled` | Enable/disable every node in a group in one deploy. |
| `set_flow_disabled` | Enable/disable an entire flow tab. |
| `set_all_flows` | Replace **all** flows at once (full/flows/nodes deploy). |
| `get_all_flows_raw` | Get the complete raw flows array (can be large). |

### Debugging
| Tool | Description |
| --- | --- |
| `inject_node` | Trigger an inject node manually. |
| `tail_debug` | Capture live debug/status messages over the `/comms` WebSocket for a few seconds, optionally triggering an inject first. |

### Inspection
| Tool | Description |
| --- | --- |
| `get_context` | Read Node-RED context variables (read-only). |
| `list_context_keys` | List variable names in a context scope (no values). |
| `list_nodes` | List installed node modules and their types. |
| `get_settings` | Get Node-RED version, runtime settings and features. |

## Notes & caveats

- **Edits deploy live.** Tools like `update_flow`, `update_node`, `delete_*` and `set_all_flows` change your running instance immediately. Point the server at a non-production instance while experimenting.
- **Context is read-only.** Node-RED's REST API does not allow writing context variables, so there is no `set_context` tool.
- **Large outputs.** `get_all_flows_raw` and unfiltered `get_context` can be huge. Prefer `list_flows` + `get_flow`, and pass a `key` to `get_context`.

## License

MIT — see [LICENSE](LICENSE).
