#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import WebSocket from "ws";

const BASE = process.env.NODERED_URL ?? "http://localhost:1880";
const USERNAME = process.env.NODERED_USERNAME;
const PASSWORD = process.env.NODERED_PASSWORD;

let authToken = null;

async function getAuthToken() {
  if (!USERNAME || !PASSWORD) return null;
  if (authToken) return authToken;
  const res = await fetch(`${BASE}/auth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_id: "node-red-admin", grant_type: "password", username: USERNAME, password: PASSWORD, scope: "*" }),
  });
  if (!res.ok) throw new Error(`Auth failed: ${res.status}`);
  const data = await res.json();
  authToken = data.access_token;
  return authToken;
}

// Parse a response body: null on 204/empty, JSON when the server says so,
// otherwise plain text (e.g. /inject returns "OK", not JSON).
async function parseRes(res) {
  if (res.status === 204) return null;
  const ct = res.headers.get("content-type") || "";
  if (ct.includes("application/json")) return res.json();
  const t = await res.text();
  return t === "" ? null : t;
}

async function nr(method, path, body, extraHeaders = {}) {
  const token = await getAuthToken();
  const headers = {
    "Content-Type": "application/json",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...extraHeaders,
  };
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  if (res.status === 401) {
    // token expired, retry once
    authToken = null;
    const newToken = await getAuthToken();
    if (newToken) {
      headers.Authorization = `Bearer ${newToken}`;
      const retry = await fetch(`${BASE}${path}`, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      if (!retry.ok) throw new Error(`${method} ${path} → ${retry.status}: ${await retry.text()}`);
      return parseRes(retry);
    }
  }
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status}: ${await res.text()}`);
  return parseRes(res);
}

function text(data) {
  return { content: [{ type: "text", text: typeof data === "string" ? data : JSON.stringify(data, null, 2) }] };
}

function commsUrl() {
  const u = new URL(BASE);
  u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
  u.pathname = u.pathname.replace(/\/$/, "") + "/comms";
  return u.toString();
}

// Connect to the Node-RED /comms WebSocket, subscribe to topics, optionally
// trigger an inject node once subscribed, and collect messages for durationMs.
async function tailComms({ topics, durationMs, injectNodeId }) {
  const token = await getAuthToken();
  return new Promise((resolve, reject) => {
    const messages = [];
    let ws;
    try {
      ws = new WebSocket(commsUrl());
    } catch (e) {
      return reject(e);
    }
    let timer;
    const finish = () => {
      clearTimeout(timer);
      try { ws.close(); } catch {}
      resolve(messages);
    };
    ws.on("open", () => {
      if (token) ws.send(JSON.stringify({ auth: token }));
      for (const t of topics) ws.send(JSON.stringify({ subscribe: t }));
      if (injectNodeId) {
        // fire after a short delay so subscriptions are registered server-side
        setTimeout(() => {
          nr("POST", `/inject/${injectNodeId}`, {}).catch(e =>
            messages.push({ topic: "_inject_error", data: String(e) })
          );
        }, 250);
      }
      timer = setTimeout(finish, durationMs);
    });
    ws.on("message", raw => {
      let parsed;
      try { parsed = JSON.parse(raw.toString()); } catch { return; }
      const arr = Array.isArray(parsed) ? parsed : [parsed];
      for (const m of arr) {
        if (m && m.auth) continue; // auth handshake reply
        messages.push(m);
      }
    });
    ws.on("error", e => { clearTimeout(timer); reject(e); });
  });
}

const server = new McpServer({ name: "nodered", version: "2.0.0" });

// ── Flow navigation ──────────────────────────────────────────────────────────

server.tool(
  "list_flows",
  "List all Node-RED flow tabs with their IDs, labels and status (lightweight — no nodes)",
  {},
  async () => {
    const all = await nr("GET", "/flows");
    const tabs = all.filter(n => n.type === "tab").map(({ id, label, disabled, info }) => ({ id, label, disabled: !!disabled, info: info || "" }));
    return text(tabs);
  }
);

server.tool(
  "get_flow",
  "Get a specific Node-RED flow tab and all its nodes by tab ID",
  { id: z.string().describe("Flow tab ID") },
  async ({ id }) => text(await nr("GET", `/flow/${id}`))
);

server.tool(
  "search_nodes",
  "Search/list nodes by flow, type, name or property. Returns COMPACT fields by default (id,type,name,wires) to stay small. Set fields='full' for complete definitions, or a CSV of field names. For one node's full definition use get_node.",
  {
    flow_id: z.string().optional().describe("Limit to nodes in this flow tab ID (great for summarizing a big flow)"),
    type: z.string().optional().describe("Filter by node type (e.g. 'function', 'api-call-service')"),
    name: z.string().optional().describe("Filter by node name (partial match, case-insensitive)"),
    property: z.string().optional().describe("Property name to search for"),
    value: z.string().optional().describe("Property value to match (partial, case-insensitive)"),
    fields: z.string().optional().describe("'full' for complete node objects, or CSV of fields e.g. 'id,type,name,entityId,service'. Default: id,type,name,wires"),
    limit: z.number().min(1).max(1000).default(200).describe("Max nodes to return"),
  },
  async ({ flow_id, type, name, property, value, fields, limit }) => {
    const all = await nr("GET", "/flows");
    const tabs = Object.fromEntries(all.filter(n => n.type === "tab").map(n => [n.id, n.label]));
    let nodes = all.filter(n => n.type !== "tab" && n.type !== "subflow");
    if (flow_id) nodes = nodes.filter(n => n.z === flow_id);
    if (type) nodes = nodes.filter(n => n.type === type);
    if (name) nodes = nodes.filter(n => n.name && n.name.toLowerCase().includes(name.toLowerCase()));
    if (property && value) nodes = nodes.filter(n => {
      const v = n[property];
      return v !== undefined && String(v).toLowerCase().includes(value.toLowerCase());
    });
    const total = nodes.length;
    const sliced = nodes.slice(0, limit);
    let out;
    if (fields === "full") {
      out = sliced.map(n => ({ ...n, _flowLabel: tabs[n.z] ?? null }));
    } else {
      const fieldList = fields ? fields.split(",").map(s => s.trim()).filter(Boolean) : ["id", "type", "name", "wires"];
      out = sliced.map(n => {
        const o = {};
        for (const f of fieldList) if (n[f] !== undefined) o[f] = n[f];
        o._flowLabel = tabs[n.z] ?? null;
        return o;
      });
    }
    const note = total > sliced.length
      ? `(showing ${sliced.length} of ${total} matches; raise 'limit' or narrow filters)\n\n`
      : `(${total} match${total === 1 ? "" : "es"})\n\n`;
    return text(note + JSON.stringify(out, null, 2));
  }
);

server.tool(
  "get_node",
  "Get the FULL definition of a single node by ID — use to inspect an example node before copying its structure (e.g. how an api-call-service node is configured)",
  { node_id: z.string().describe("Node ID") },
  async ({ node_id }) => {
    const all = await nr("GET", "/flows");
    const node = all.find(n => n.id === node_id);
    if (!node) throw new Error(`Node ${node_id} not found`);
    const tab = all.find(n => n.id === node.z && n.type === "tab");
    return text({ ...node, _flowLabel: tab ? tab.label : null });
  }
);

// ── Flow editing ─────────────────────────────────────────────────────────────

server.tool(
  "create_flow",
  "Create a new Node-RED flow tab with nodes (deploys immediately)",
  {
    label: z.string().describe("Tab label visible in the editor"),
    nodes: z.array(z.record(z.any())).default([]).describe("Array of node objects for this flow"),
  },
  async ({ label, nodes }) => text(await nr("POST", "/flow", { label, nodes }))
);

server.tool(
  "update_flow",
  "Replace all nodes in an existing Node-RED flow tab (deploys immediately)",
  {
    id: z.string().describe("Flow tab ID to update"),
    label: z.string().optional().describe("New tab label (optional, keeps current if omitted)"),
    nodes: z.array(z.record(z.any())).describe("New complete array of node objects for this flow"),
  },
  async ({ id, label, nodes }) => {
    const current = await nr("GET", `/flow/${id}`);
    return text(await nr("PUT", `/flow/${id}`, { ...current, id, ...(label ? { label } : {}), nodes }));
  }
);

server.tool(
  "add_nodes",
  "Append NEW nodes to an existing flow tab WITHOUT resending the existing ones (fetches the flow, appends, redeploys). The safe additive alternative to update_flow — use it when you want to add nodes to a flow whose other nodes (e.g. large function bodies) you don't want to risk re-transcribing. Each node's 'z' is set to the flow id automatically if omitted. Rejects node IDs that already exist in the flow.",
  {
    flow_id: z.string().describe("Flow tab ID to append nodes to"),
    nodes: z.array(z.record(z.any())).describe("Array of NEW node objects to append (each needs a unique 'id' and 'type'; 'z' is filled in automatically if missing). Wire them to existing nodes by putting those nodes' IDs in 'wires'."),
  },
  async ({ flow_id, nodes }) => {
    const flow = await nr("GET", `/flow/${flow_id}`);
    if (!flow || !Array.isArray(flow.nodes)) throw new Error(`Flow ${flow_id} not found`);
    const existing = new Set(flow.nodes.map(n => n.id));
    const added = [];
    for (const node of nodes) {
      if (!node || typeof node !== "object") throw new Error("Each node must be an object");
      if (!node.id) throw new Error("Each node must have an 'id'");
      if (!node.type) throw new Error(`Node ${node.id} must have a 'type'`);
      if (existing.has(node.id)) throw new Error(`Node id ${node.id} already exists in flow ${flow_id}`);
      flow.nodes.push({ ...node, z: node.z || flow_id });
      existing.add(node.id);
      added.push(node.id);
    }
    await nr("PUT", `/flow/${flow_id}`, flow);
    return text(`Added ${added.length} node(s) to flow ${flow_id}: ${added.join(", ")}`);
  }
);

server.tool(
  "update_node",
  "Update a single node within a flow. Fetches the flow, patches the node, and redeploys.",
  {
    node_id: z.string().describe("Node ID to update"),
    changes: z.record(z.any()).describe("Properties to merge into the node (e.g. {name, func, topic, payload})"),
  },
  async ({ node_id, changes }) => {
    const all = await nr("GET", "/flows");
    const node = all.find(n => n.id === node_id);
    if (!node) throw new Error(`Node ${node_id} not found`);
    const flowId = node.z;
    if (!flowId) throw new Error(`Node ${node_id} has no parent flow (z field missing)`);
    const flow = await nr("GET", `/flow/${flowId}`);
    flow.nodes = flow.nodes.map(n => n.id === node_id ? { ...n, ...changes } : n);
    return text(await nr("PUT", `/flow/${flowId}`, flow));
  }
);

server.tool(
  "delete_node",
  "Delete a single node from a flow by node ID",
  { node_id: z.string().describe("Node ID to delete") },
  async ({ node_id }) => {
    const all = await nr("GET", "/flows");
    const node = all.find(n => n.id === node_id);
    if (!node) throw new Error(`Node ${node_id} not found`);
    const flow = await nr("GET", `/flow/${node.z}`);
    flow.nodes = flow.nodes.filter(n => n.id !== node_id);
    await nr("PUT", `/flow/${node.z}`, flow);
    return text(`Node ${node_id} deleted from flow ${node.z}.`);
  }
);

server.tool(
  "set_group_disabled",
  "Enable or disable ALL nodes in a group (by group node ID) in a single deploy — sets the 'd' (disabled) flag on every node whose g === group_id. Use to switch off a whole group like the editor's 'Disable group' action.",
  {
    group_id: z.string().describe("Group node ID"),
    disabled: z.boolean().describe("true = disable every node in the group, false = re-enable"),
  },
  async ({ group_id, disabled }) => {
    const all = await nr("GET", "/flows");
    const groupNode = all.find(n => n.id === group_id && n.type === "group");
    if (!groupNode) throw new Error(`Group ${group_id} not found`);
    let count = 0;
    for (const n of all) {
      if (n.g === group_id && n.type !== "group") {
        if (disabled) n.d = true; else delete n.d;
        count++;
      }
    }
    await nr("POST", "/flows", all, { "Node-RED-Deployment-Type": "nodes" });
    return text(`Group "${groupNode.name || group_id}" ${disabled ? "disabled" : "enabled"} — ${count} node(s) affected.`);
  }
);

server.tool(
  "delete_flow",
  "Delete a Node-RED flow tab by ID",
  { id: z.string().describe("Flow tab ID to delete") },
  async ({ id }) => {
    await nr("DELETE", `/flow/${id}`);
    return text(`Flow ${id} deleted.`);
  }
);

server.tool(
  "set_all_flows",
  "Replace ALL Node-RED flows at once (full deploy). Pass the complete flows array as returned by get_all_flows_raw.",
  {
    flows: z.array(z.record(z.any())).describe("Full array of all node objects"),
    deploy_type: z.enum(["full", "flows", "nodes"]).default("full").describe("Deploy scope: full=redeploy everything, flows=only changed flows, nodes=only changed nodes"),
  },
  async ({ flows, deploy_type }) => {
    await nr("POST", "/flows", flows, { "Node-RED-Deployment-Type": deploy_type });
    return text(`All flows deployed (${deploy_type}).`);
  }
);

server.tool(
  "get_all_flows_raw",
  "Get the complete raw flows array (all tabs + all nodes). WARNING: can be very large. Use list_flows + get_flow for normal browsing.",
  {},
  async () => {
    const all = await nr("GET", "/flows");
    return text(`Total objects: ${all.length} (tabs: ${all.filter(n=>n.type==='tab').length}, nodes: ${all.filter(n=>n.type!=='tab').length})\n\n${JSON.stringify(all, null, 2)}`);
  }
);

// ── Debugging ────────────────────────────────────────────────────────────────

server.tool(
  "inject_node",
  "Trigger an inject node manually (equivalent to clicking the inject button in the editor)",
  { node_id: z.string().describe("ID of the inject node to trigger") },
  async ({ node_id }) => {
    const result = await nr("POST", `/inject/${node_id}`, {});
    return text(result ?? "Inject triggered.");
  }
);

server.tool(
  "tail_debug",
  "Capture live debug/status messages from Node-RED for a few seconds (the editor's debug sidebar over WebSocket). Optionally trigger an inject node first and watch what flows through.",
  {
    duration_seconds: z.number().min(1).max(60).default(5).describe("How long to listen (seconds)"),
    topics: z.array(z.string()).default(["debug", "status/#"]).describe("Comms topics to subscribe to. 'debug'=debug node output, 'status/#'=node status badges, 'notification/#'=runtime notifications"),
    inject_node_id: z.string().optional().describe("Optional inject node ID to trigger right after subscribing (avoids missing the burst)"),
    max_messages: z.number().min(1).max(500).default(100).describe("Cap on returned messages"),
  },
  async ({ duration_seconds, topics, inject_node_id, max_messages }) => {
    const msgs = await tailComms({ topics, durationMs: duration_seconds * 1000, injectNodeId: inject_node_id });
    let out = msgs;
    let truncatedNote = "";
    if (msgs.length > max_messages) {
      out = msgs.slice(-max_messages);
      truncatedNote = `\n(showing last ${max_messages} of ${msgs.length} messages)`;
    }
    const header = `Captured ${msgs.length} message(s) over ${duration_seconds}s on topics [${topics.join(", ")}]${inject_node_id ? `, triggered inject ${inject_node_id}` : ""}.${truncatedNote}\n\n`;
    return text(header + JSON.stringify(out, null, 2));
  }
);

server.tool(
  "set_flow_disabled",
  "Enable or disable an entire flow tab (useful for isolating flows while debugging). Redeploys.",
  {
    id: z.string().describe("Flow tab ID"),
    disabled: z.boolean().describe("true = disable the flow, false = enable it"),
  },
  async ({ id, disabled }) => {
    const flow = await nr("GET", `/flow/${id}`);
    flow.disabled = disabled;
    await nr("PUT", `/flow/${id}`, flow);
    return text(`Flow ${id} (${flow.label}) ${disabled ? "disabled" : "enabled"}.`);
  }
);

server.tool(
  "get_context",
  "Read Node-RED context variables (read-only — Node-RED's REST API does not allow writing context). Without 'key' the ENTIRE store is returned, which can be huge; pass 'key' to read one variable. The response shape is {storeName: {key: {msg, format}}} when no key is given.",
  {
    scope: z.enum(["global", "flow", "node"]).describe("Context scope"),
    id: z.string().optional().describe("Flow or node ID (required for flow/node scope)"),
    key: z.string().optional().describe("Single variable name to read (recommended — avoids dumping the whole store)"),
    store: z.string().optional().describe("Context store name (e.g. 'default', 'memory', 'file')"),
  },
  async ({ scope, id, key, store }) => {
    let path = `/context/${scope}`;
    if (scope !== "global") {
      if (!id) throw new Error(`id is required for scope '${scope}'`);
      path += `/${id}`;
    }
    if (key) path += `/${encodeURIComponent(key)}`;
    if (store) path += `?store=${encodeURIComponent(store)}`;
    return text(await nr("GET", path));
  }
);

server.tool(
  "list_context_keys",
  "List just the variable names in a context scope (no values) — safe way to discover what's there before reading a specific key with get_context.",
  {
    scope: z.enum(["global", "flow", "node"]).describe("Context scope"),
    id: z.string().optional().describe("Flow or node ID (required for flow/node scope)"),
  },
  async ({ scope, id }) => {
    let path = `/context/${scope}`;
    if (scope !== "global") {
      if (!id) throw new Error(`id is required for scope '${scope}'`);
      path += `/${id}`;
    }
    const data = await nr("GET", path);
    // shape: { storeName: { key: {...} } }
    const out = {};
    for (const [storeName, vars] of Object.entries(data || {})) {
      out[storeName] = vars && typeof vars === "object" ? Object.keys(vars) : [];
    }
    return text(out);
  }
);

// ── Info ─────────────────────────────────────────────────────────────────────

server.tool(
  "list_nodes",
  "List all installed Node-RED node modules and their node types",
  {},
  async () => text(await nr("GET", "/nodes"))
);

server.tool(
  "get_settings",
  "Get Node-RED version, runtime settings and available features",
  {},
  async () => text(await nr("GET", "/settings"))
);

await server.connect(new StdioServerTransport());
