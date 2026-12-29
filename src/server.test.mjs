import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { after, before, test } from "node:test";

const SERVER = new URL("./server.mjs", import.meta.url).pathname;
const MESSAGES = [
  { id: "2", timestamp: "t2", content: "new", author: { username: "ana", global_name: "Ana" }, message_reference: { message_id: "1" } },
  { id: "1", timestamp: "t1", content: "", author: { username: "alert", bot: true }, embeds: [{ title: "Alert", description: "Down" }], attachments: [{ filename: "a.png", url: "https://example.test/a.png" }] },
];

const BOT_ID = "100";
// Webhooks that cannot be reused: owned by another bot, missing token, or different name.
const FOREIGN_WEBHOOKS = [
  { id: "50", name: "mcp-relay", user: { id: "777" }, token: "other-bot" },
  { id: "51", name: "mcp-relay", user: { id: BOT_ID } },
  { id: "52", name: "other", user: { id: BOT_ID }, token: "other" },
];
// VIEW_CHANNEL = 1024, SEND_MESSAGES = 2048.
const HIDDEN_FROM_EVERYONE = { id: "9", type: 0, allow: "0", deny: "1024" };
const spoilerMessage = (id, message) => ({ id, timestamp: `t${id}`, content: "", author: { username: "ana" }, ...message });
// Discord parses each list item, quote, style, and link on its own, so stray bars or backticks do not pair with a later spoiler.
const SCOPED_SPOILERS = [
  "- run a || b\n- key: ||secret||",
  "> a || b\n||secret||",
  "# a || b\n||secret||",
  "**a || b** ||secret||",
  "[a || b](https://example.test) ||secret||",
  "<https://example.test/?q=a||b> ||secret||",
  "- a ` b\n- ||secret|| `",
  "```a```` ||secret|| ```b```",
  "\\`||secret||`",
];
const CHANNEL_ROUTES = {
  "/channels/20/messages?limit=50": [
    spoilerMessage("3", { content: "a || b, |c|, `d`" }),
    spoilerMessage("2", { content: "||secret-1\nsecret-2||" }),
    spoilerMessage("1", { content: "key: ||secret-1|| and ||`secret-2`|| end" }),
  ],
  "/channels/22/messages?limit=50": SCOPED_SPOILERS.map((content, index) => spoilerMessage(String(index), { content })),
  "/channels/21/messages?limit=50": [
    spoilerMessage("4", { content: "- a || b\n- ||https://example.test/secret||", embeds: [{ title: "secret" }] }),
    spoilerMessage("3", {
      attachments: [
        { filename: "SPOILER_secret.png", url: "https://example.test/SPOILER_secret.png" },
        { filename: "secret.png", url: "https://example.test/secret.png", flags: 8 },
        { filename: "a.png", url: "https://example.test/a.png", flags: 4 },
      ],
    }),
    spoilerMessage("2", { content: "||https://example.test/secret||", embeds: [{ title: "secret", description: "secret" }] }),
    spoilerMessage("1", { content: "||secret|| https://example.test", embeds: [{ title: "Key ||secret||", description: "use ||secret|| now" }] }),
  ],
  "/channels/10": { id: "10", type: 4, guild_id: "9", name: "Team", permission_overwrites: [HIDDEN_FROM_EVERYONE] },
  "/channels/11": {
    id: "11",
    type: 0,
    guild_id: "9",
    name: "general",
    parent_id: "10",
    permission_overwrites: [HIDDEN_FROM_EVERYONE, { id: "21", type: 1, allow: "3072", deny: "0" }],
  },
  "/channels/11/webhooks": FOREIGN_WEBHOOKS,
  "/channels/11/messages/5": { id: "5", content: "who can review?", author: { id: "23", username: "carla" } },
  "/channels/13": { id: "13", type: 11, guild_id: "9", parent_id: "14" },
  "/channels/14/webhooks": [...FOREIGN_WEBHOOKS, { id: "60", name: "mcp-relay", user: { id: BOT_ID }, token: "old-token" }],
};
const MEMBERS = {
  "/guilds/9/members/21": { nick: "Alex Ops", avatar: "g21", user: { id: "21", username: "alex", global_name: "Alex", avatar: "u21" } },
  "/guilds/9/members/23": { nick: null, avatar: null, user: { id: "23", username: "carla", global_name: "Carla", avatar: "u23" } },
  "/guilds/9/members/25": { nick: "Discord Mod", avatar: null, user: { id: "25", username: "mod", global_name: null, avatar: null } },
  "/guilds/9/members/24": { nick: "n".repeat(100), avatar: null, user: { id: "24", username: "nora", global_name: null, avatar: null } },
  // 5 << 22: Discord default embed avatar index is (id >> 22) % 6.
  "/guilds/9/members/20971520": { nick: null, avatar: null, user: { id: "20971520", username: "dani", global_name: null, avatar: null } },
};

let api;
let apiUrl;
let requests = [];
let rateLimited = false;

before(async () => {
  api = createServer((request, response) => {
    const recorded = {
      method: request.method,
      url: request.url,
      authorization: request.headers.authorization,
      contentType: request.headers["content-type"],
      auditReason: request.headers["x-audit-log-reason"],
      body: "",
    };
    requests.push(recorded);
    if (request.method === "PUT") {
      request.on("data", (chunk) => (recorded.body += chunk));
      return request.on("end", () => {
        response.writeHead(204);
        response.end();
      });
    }
    if (request.method === "POST" || request.method === "PATCH") {
      request.on("data", (chunk) => (recorded.body += chunk));
      return request.on("end", () => {
        // Mirror Discord: return payload plus one attachment entry per uploaded files[n] part.
        const created = recorded.contentType === "application/json"
          ? JSON.parse(recorded.body)
          : { attachments: recorded.body.match(/name="files\[\d+\]"/g) ?? [] };
        const webhookToken = /^\/channels\/\d+\/webhooks$/.test(request.url) && { token: "new-token" };
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ ...created, ...webhookToken, id: "99" }));
      });
    }
    if (request.headers.authorization === "Bot bad-token") {
      response.writeHead(401, { "Content-Type": "application/json" });
      return response.end(JSON.stringify({ message: "401: Unauthorized" }));
    }
    const json = (status, body) => {
      response.writeHead(status, { "Content-Type": "application/json" });
      response.end(JSON.stringify(body));
    };
    if (request.url.startsWith("/channels/429/") && !rateLimited) {
      rateLimited = true;
      return json(429, { retry_after: 0.01 });
    }
    if (request.url.startsWith("/channels/403/")) return json(403, { message: "Missing Access" });
    if (request.url in CHANNEL_ROUTES) return json(200, CHANNEL_ROUTES[request.url]);
    if (request.url.startsWith("/channels/")) return json(200, MESSAGES);
    if (request.url === "/users/@me") return json(200, { id: BOT_ID, username: "test-bot" });
    if (request.url === "/users/@me/guilds") return json(200, [{ id: "9", name: "Workspace" }]);
    if (request.url === "/guilds/9/channels") {
      return json(200, [
        { id: "15", type: 2, name: "lounge", parent_id: "10", position: 0, permission_overwrites: [] },
        { id: "11", type: 0, name: "general", parent_id: "10", position: 1, permission_overwrites: [HIDDEN_FROM_EVERYONE] },
        { id: "10", type: 4, name: "Team", position: 0, permission_overwrites: [HIDDEN_FROM_EVERYONE] },
        { id: "12", type: 2, name: "voice", position: 0, permission_overwrites: [] },
      ]);
    }
    if (request.url === "/guilds/9/roles") {
      return json(200, [
        { id: "9", name: "@everyone", position: 0, permissions: "3072" },
        { id: "30", name: "Mods", position: 1, permissions: "8" },
      ]);
    }
    if (request.url.startsWith("/guilds/9/members/search?query=nobody&")) return json(200, []);
    if (request.url.startsWith("/guilds/9/members/search?")) {
      return json(200, [
        { nick: "Alex Ops", user: { id: "21", username: "alex", global_name: "Alex" } },
        { nick: null, user: { id: "22", username: "alexbot", bot: true } },
      ]);
    }
    if (request.url in MEMBERS) return json(200, MEMBERS[request.url]);
    if (request.url === "/guilds/9/threads/active") return json(200, { threads: [{ id: "13", name: "thread", parent_id: "11" }] });
    return json(404, { message: "Not Found" });
  });
  await new Promise((resolve) => api.listen(0, "127.0.0.1", resolve));
  apiUrl = `http://127.0.0.1:${api.address().port}`;
});

after(() => api.close());

const tokenPath = (home) => join(home, ".config", "discord-mcp", "token");

async function withServer(savedToken, run, extraEnv = {}) {
  const home = mkdtempSync(join(tmpdir(), "discord-mcp-"));
  if (savedToken) {
    mkdirSync(dirname(tokenPath(home)), { recursive: true });
    writeFileSync(tokenPath(home), `${savedToken}\n`);
  }
  if (typeof extraEnv === "function") extraEnv = extraEnv(home);
  const server = spawn(process.execPath, [SERVER], {
    env: { PATH: process.env.PATH, DISCORD_API_URL: apiUrl, HOME: home, ...extraEnv },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const lines = createInterface({ input: server.stdout })[Symbol.asyncIterator]();
  let id = 0;
  const rpc = async (method, params) => {
    server.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params })}\n`);
    return JSON.parse((await lines.next()).value);
  };
  const tool = async (name, args) => (await rpc("tools/call", { name, arguments: args })).result;
  try {
    await run({ rpc, tool, server, lines, home });
  } finally {
    server.kill();
    rmSync(home, { recursive: true, force: true });
  }
}

const withToken = (run) => withServer("test-token", run);

const payloadOf = ({ body }) => JSON.parse(body.match(/name="payload_json"\r\n(?:.+\r\n)*\r\n(.*)\r\n/)[1]);
const webhookExecution = () => requests.find(({ url }) => url.startsWith("/webhooks/"));

test("responds to initialize and exposes all tools", () =>
  withToken(async ({ rpc }) => {
    const init = await rpc("initialize", { protocolVersion: "2025-06-18" });
    assert.equal(init.result.protocolVersion, "2025-06-18");
    const { result } = await rpc("tools/list");
    assert.deepEqual(result.tools.map((tool) => tool.name), [
      "set_token",
      "list_channels",
      "read_messages",
      "send_message",
      "edit_message",
      "add_reaction",
      "create_thread",
      "find_member",
      "get_server_layout",
      "get_channel_permissions",
      "create_channel",
      "edit_channel",
      "delete_channel",
      "set_channel_permissions",
    ]);
  }));

test("returns error for unknown method and ignores notifications", () =>
  withToken(async ({ rpc, server }) => {
    server.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    assert.equal((await rpc("nope")).error.code, -32601);
  }));

test("survives non-JSON input line", () =>
  withToken(async ({ rpc, server, lines }) => {
    server.stdin.write("not json\n");
    assert.equal(JSON.parse((await lines.next()).value).error.code, -32700);
    assert.ok((await rpc("ping")).result);
  }));

test("prompts to ask the user for a token when missing without crashing", () =>
  withServer(null, async ({ tool, rpc }) => {
    const result = await tool("list_channels", {});
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /Ask the user.*set_token/);
    assert.ok((await rpc("ping")).result);
  }));

test("accepts DISCORD_BOT_TOKEN env var when no token file exists", () =>
  withServer(
    null,
    async ({ tool }) => {
      requests = [];
      const result = await tool("list_channels", {});
      assert.equal(result.isError, undefined);
      assert.equal(requests[0].authorization, "Bot env-token");
    },
    { DISCORD_BOT_TOKEN: "env-token" },
  ));

test("the default token file takes precedence over DISCORD_BOT_TOKEN", () =>
  withServer(
    "default-token",
    async ({ tool }) => {
      requests = [];
      assert.equal((await tool("list_channels", {})).isError, undefined);
      assert.equal(requests[0].authorization, "Bot default-token");
    },
    { DISCORD_BOT_TOKEN: "env-token" },
  ));

test("DISCORD_MCP_TOKEN_FILE isolates reads and writes from both default credentials", () =>
  withServer(
    "default-token",
    async ({ tool, home }) => {
      const path = join(home, "project", "token");
      requests = [];
      assert.match((await tool("list_channels", {})).content[0].text, /Missing Discord token.*set_token/);
      assert.equal(requests.length, 0);

      assert.equal((await tool("set_token", { token: "project-token" })).isError, undefined);
      assert.equal(readFileSync(path, "utf8"), "project-token\n");
      assert.equal(statSync(dirname(path)).mode & 0o777, 0o700);
      assert.equal(statSync(path).mode & 0o777, 0o600);
      requests = [];
      assert.equal((await tool("list_channels", {})).isError, undefined);
      assert.ok(requests.length > 0 && requests.every((req) => req.authorization === "Bot project-token"));

      chmodSync(path, 0o644);
      writeFileSync(path, "invalid token");
      requests = [];
      assert.match((await tool("list_channels", {})).content[0].text, /Invalid Discord token file/);
      assert.equal(requests.length, 0);
      assert.equal((await tool("set_token", { token: "replacement" })).isError, undefined);
      assert.equal(statSync(path).mode & 0o777, 0o600);
      assert.equal(readFileSync(path, "utf8"), "replacement\n");
      assert.equal(readFileSync(tokenPath(home), "utf8"), "default-token\n");
    },
    (home) => ({ DISCORD_MCP_TOKEN_FILE: join(home, "project", "token"), DISCORD_BOT_TOKEN: "env-token" }),
  ));

for (const path of ["", "relative/token"]) {
  test(`rejects DISCORD_MCP_TOKEN_FILE=${JSON.stringify(path)} before contacting Discord`, () =>
    withServer(
      "default-token",
      async ({ tool }) => {
        requests = [];
        assert.match((await tool("list_channels", {})).content[0].text, /DISCORD_MCP_TOKEN_FILE.*absolute/);
        assert.match((await tool("set_token", { token: "new-token" })).content[0].text, /DISCORD_MCP_TOKEN_FILE.*absolute/);
        assert.equal(requests.length, 0);
      },
      { DISCORD_MCP_TOKEN_FILE: path },
    ));
}

test("set_token validates and saves the token and works without restart", () =>
  withServer(null, async ({ tool, home }) => {
    const saved = await tool("set_token", { token: " new-token\n" });
    assert.equal(saved.content[0].text, "Token saved. Connected bot: test-bot.");
    assert.equal(readFileSync(tokenPath(home), "utf8"), "new-token\n");
    assert.equal(statSync(tokenPath(home)).mode & 0o777, 0o600);
    requests = [];
    assert.equal((await tool("list_channels", {})).isError, undefined);
    assert.equal(requests[0].authorization, "Bot new-token");
  }));

test("set_token refuses invalid or rejected tokens", () =>
  withServer(null, async ({ tool, home }) => {
    assert.match((await tool("set_token", { token: "bad-token" })).content[0].text, /rejected the token/);
    requests = [];
    const malformed = await tool("set_token", { token: "two words" });
    assert.equal(malformed.isError, true);
    assert.doesNotMatch(malformed.content[0].text, /two words/);
    assert.equal(requests.length, 0);
    assert.equal(existsSync(tokenPath(home)), false);
  }));

test("prompts for a new token when saved token is rejected", () =>
  withServer("bad-token", async ({ tool }) => {
    assert.match((await tool("list_channels", {})).content[0].text, /rejected the token.*set_token/);
  }));

test("lists text channels and threads with categories", () =>
  withToken(async ({ tool }) => {
    const { content } = await tool("list_channels", {});
    assert.equal(content[0].text, "Server Workspace\n11 Team / #general\n13 #general > thread");
  }));

test("reads messages oldest-first with embeds, attachments, and replies", () =>
  withToken(async ({ tool }) => {
    requests = [];
    const { content } = await tool("read_messages", { channel_id: "11", limit: 500, before: "5" });
    assert.equal(
      content[0].text,
      "[1] t1 alert [bot]: \n  embed: Alert - Down\n  attachment: a.png https://example.test/a.png\n[2] t2 Ana (ana) replying to 1: new",
    );
    assert.equal(requests[0].url, "/channels/11/messages?limit=100&before=5");
    assert.equal(requests[0].authorization, "Bot test-token");
  }));

test("hides everything from the first to the last spoiler bars and keeps a lone pair of bars", () =>
  withToken(async ({ tool }) => {
    const { content } = await tool("read_messages", { channel_id: "20" });
    assert.equal(content[0].text, [
      "[1] t1 ana: key: [spoiler hidden] end",
      "[2] t2 ana: [spoiler hidden]",
      "[3] t3 ana: a || b, |c|, `d`",
    ].join("\n"));
  }));

test("hides spoilers next to stray bars or backticks", () =>
  withToken(async ({ tool }) => {
    const { content } = await tool("read_messages", { channel_id: "22" });
    assert.equal(content[0].text.match(/\[spoiler hidden\]/g)?.length, SCOPED_SPOILERS.length);
    assert.doesNotMatch(content[0].text, /secret/);
  }));

test("hides spoilers in embeds, previews of spoiler links, and spoiler attachments", () =>
  withToken(async ({ tool }) => {
    const { content } = await tool("read_messages", { channel_id: "21" });
    assert.equal(content[0].text, [
      "[1] t1 ana: [spoiler hidden] https://example.test",
      "  embed: Key [spoiler hidden] - use [spoiler hidden] now",
      "[2] t2 ana: [spoiler hidden]",
      "  embed: [spoiler hidden]",
      "[3] t3 ana: ",
      "  attachment: [spoiler hidden]",
      "  attachment: [spoiler hidden]",
      "  attachment: a.png https://example.test/a.png",
      "[4] t4 ana: - a [spoiler hidden]",
      "  embed: [spoiler hidden]",
    ].join("\n"));
  }));

test("rejects non-snowflake IDs without calling Discord", () =>
  withToken(async ({ tool }) => {
    requests = [];
    for (const [name, args] of [["read_messages", {}], ["send_message", { content: "hi", send_as: "21" }]]) {
      const result = await tool(name, { channel_id: "../guilds/9", ...args });
      assert.equal(result.isError, true);
    }
    assert.equal(requests.length, 0);
  }));

test("rejects send_message without send_as or without content and files", () =>
  withToken(async ({ tool }) => {
    requests = [];
    for (const [args, error] of [
      [{ content: "hi" }, /Missing send_as/],
      [{ content: "  ", send_as: "21" }, /Missing content/],
    ]) {
      const result = await tool("send_message", { channel_id: "11", ...args });
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, error);
    }
    assert.equal(requests.length, 0);
  }));

test("sends via channel webhook with member nickname and avatar without notifying everyone or roles", () =>
  withToken(async ({ tool }) => {
    requests = [];
    const { content } = await tool("send_message", { channel_id: "11", content: "hi @everyone", send_as: "21" });
    assert.equal(content[0].text, "Message sent as Alex Ops: 99.");
    const create = requests.find(({ method, url }) => method === "POST" && url === "/channels/11/webhooks");
    assert.deepEqual(JSON.parse(create.body), { name: "mcp-relay" });
    assert.equal(create.authorization, "Bot test-token");
    const execution = webhookExecution();
    assert.equal(execution.url, "/webhooks/99/new-token?wait=true");
    assert.equal(execution.authorization, undefined);
    assert.deepEqual(payloadOf(execution), {
      allowed_mentions: { parse: ["users"] },
      content: "hi @everyone",
      username: "Alex Ops",
      avatar_url: "https://cdn.discordapp.com/guilds/9/users/21/avatars/g21.png",
    });
  }));

test("rejects a sender name Discord forbids before touching webhooks", () =>
  withToken(async ({ tool }) => {
    requests = [];
    const result = await tool("send_message", { channel_id: "11", content: "hi", send_as: "25" });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /contain "discord" or "clyde".*"Discord Mod"/);
    assert.ok(!requests.some(({ url }) => url.includes("/webhooks")));
  }));

test("reuses parent channel webhook for threads and passes thread_id", () =>
  withToken(async ({ tool }) => {
    requests = [];
    await tool("send_message", { channel_id: "13", content: "done", send_as: "23" });
    assert.ok(!requests.some(({ method, url }) => method === "POST" && url.endsWith("/webhooks")));
    const execution = webhookExecution();
    assert.equal(execution.url, "/webhooks/60/old-token?wait=true&thread_id=13");
    const { username, avatar_url } = payloadOf(execution);
    assert.equal(username, "Carla");
    assert.equal(avatar_url, "https://cdn.discordapp.com/avatars/23/u23.png");
  }));

test("appends MCP client name from initialize and caps username at 80 characters", async () => {
  for (const [clientInfo, send_as, username] of [
    [{ name: "claude-code", version: "2.0" }, "21", "Alex Ops (from Claude)"],
    [{ name: "codex-mcp-client", version: "0.1" }, "21", "Alex Ops (from Codex)"],
    [{ name: "antigravity-cli", version: "1.0" }, "21", "Alex Ops (from Antigravity)"],
    [{ name: "Zed", version: "1" }, "21", "Alex Ops (from Zed)"],
    [undefined, "21", "Alex Ops"],
    [{ name: "claude-ai", version: "1" }, "24", `${"n".repeat(80 - " (from Claude)".length)} (from Claude)`],
  ]) {
    await withToken(async ({ rpc, tool }) => {
      await rpc("initialize", { protocolVersion: "2025-06-18", ...(clientInfo && { clientInfo }) });
      requests = [];
      await tool("send_message", { channel_id: "11", content: "hi", send_as });
      assert.equal(payloadOf(webhookExecution()).username, username);
    });
  }
});

test("uploads message.txt when over 2000 chars and uses default avatar when missing", () =>
  withToken(async ({ tool }) => {
    requests = [];
    await tool("send_message", { channel_id: "11", content: "x".repeat(2000), send_as: "20971520" });
    assert.ok(!webhookExecution().body.includes("message.txt"));
    requests = [];
    const long = "x".repeat(2001);
    await tool("send_message", { channel_id: "11", content: long, send_as: "20971520" });
    const execution = webhookExecution();
    assert.ok(execution.body.includes('filename="message.txt"'));
    assert.ok(execution.body.includes(long));
    const { username, avatar_url, content } = payloadOf(execution);
    assert.equal(content, "");
    assert.equal(username, "dani");
    assert.equal(avatar_url, "https://cdn.discordapp.com/embed/avatars/5.png");
  }));

test("attaches files with their filenames alongside long or empty text", () =>
  withToken(async ({ tool, home }) => {
    const file = join(home, "report.csv");
    writeFileSync(file, "a,b\n1,2\n");
    requests = [];
    const { content } = await tool("send_message", { channel_id: "11", content: "", send_as: "21", files: [file] });
    assert.equal(content[0].text, "Message sent as Alex Ops with 1 attachment(s): 99.");
    assert.match(webhookExecution().body, /name="files\[0\]"; filename="report\.csv"\r\n[^]*?a,b\n1,2\n/);
    requests = [];
    await tool("send_message", { channel_id: "11", content: "x".repeat(2001), send_as: "21", files: [file] });
    const execution = webhookExecution();
    assert.ok(execution.body.includes('name="files[0]"; filename="report.csv"'));
    assert.ok(execution.body.includes('name="files[1]"; filename="message.txt"'));
  }));

test("rejects invalid file paths or oversized uploads without calling Discord", () =>
  withToken(async ({ tool, home }) => {
    const big = join(home, "large.bin");
    writeFileSync(big, "");
    truncateSync(big, 10 * 1024 * 1024 + 1);
    requests = [];
    for (const [files, error] of [
      [["report.csv"], /must be absolute/],
      [[join(home, "missing.csv")], /does not exist/],
      [[home], /not a file/],
      [[big], /at most 10 MB/],
    ]) {
      const result = await tool("send_message", { channel_id: "11", content: "hi", send_as: "21", files });
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, error);
    }
    assert.equal(requests.length, 0);
  }));

test("replies by mentioning original author and linking original message, including long text", () =>
  withToken(async ({ tool }) => {
    const header = "-# ↪ <@23> https://discord.com/channels/9/11/5";
    requests = [];
    await tool("send_message", { channel_id: "11", content: "done", send_as: "21", reply_to: "5" });
    assert.ok(requests.some(({ method, url }) => method === "GET" && url === "/channels/11/messages/5"));
    const payload = payloadOf(webhookExecution());
    assert.equal(payload.content, `${header}\ndone`);
    assert.equal(payload.message_reference, undefined);
    requests = [];
    const long = "x".repeat(2000);
    await tool("send_message", { channel_id: "11", content: long, send_as: "21", reply_to: "5" });
    const execution = webhookExecution();
    assert.equal(payloadOf(execution).content, header);
    assert.match(execution.body, new RegExp(`filename="message\\.txt"\\r\\nContent-Type: text/plain\\r\\n\\r\\n${long}\\r\\n`));
  }));

test("edits through channel or thread webhook without notifying everyone or roles", () =>
  withToken(async ({ tool }) => {
    requests = [];
    const { content } = await tool("edit_message", { channel_id: "11", message_id: "5", content: "fixed @everyone" });
    assert.equal(content[0].text, "Message edited: 99.");
    const edit = requests.find(({ method }) => method === "PATCH");
    assert.equal(edit.url, "/webhooks/99/new-token/messages/5");
    assert.equal(edit.authorization, undefined);
    assert.equal(edit.contentType, "application/json");
    assert.deepEqual(JSON.parse(edit.body), { content: "fixed @everyone", allowed_mentions: { parse: ["users"] } });
    requests = [];
    await tool("edit_message", { channel_id: "13", message_id: "5", content: "in thread" });
    assert.equal(requests.find(({ method }) => method === "PATCH").url, "/webhooks/60/old-token/messages/5?thread_id=13");
  }));

test("rejects empty or over-limit edits", () =>
  withToken(async ({ tool }) => {
    requests = [];
    for (const [content, error] of [["  ", /Missing content/], ["x".repeat(2001), /exceeds 2000/]]) {
      const result = await tool("edit_message", { channel_id: "11", message_id: "5", content });
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, error);
    }
    assert.equal(requests.length, 0);
  }));

test("adds unicode and custom emoji reactions", () =>
  withToken(async ({ tool }) => {
    requests = [];
    for (const emoji of ["👍", "wave:123", "<:wave:123>", "<a:dance:456>"]) {
      assert.equal((await tool("add_reaction", { channel_id: "11", message_id: "5", emoji })).isError, undefined);
    }
    assert.deepEqual(
      requests.map(({ method, url }) => `${method} ${url}`),
      [
        "PUT /channels/11/messages/5/reactions/%F0%9F%91%8D/@me",
        "PUT /channels/11/messages/5/reactions/wave%3A123/@me",
        "PUT /channels/11/messages/5/reactions/wave%3A123/@me",
        "PUT /channels/11/messages/5/reactions/dance%3A456/@me",
      ],
    );
  }));

test("creates threads from a message or standalone and trims names to 100 chars", () =>
  withToken(async ({ tool }) => {
    const name = "h".repeat(120);
    requests = [];
    const fromMessage = await tool("create_thread", { channel_id: "11", message_id: "5", name: ` ${name} ` });
    assert.equal(fromMessage.content[0].text, `Thread created: 99 (${"h".repeat(100)}).`);
    await tool("create_thread", { channel_id: "11", name: "standalone" });
    assert.equal(requests[0].url, "/channels/11/messages/5/threads");
    assert.deepEqual(JSON.parse(requests[0].body), { name: "h".repeat(100) });
    assert.equal(requests[1].url, "/channels/11/threads");
    assert.deepEqual(JSON.parse(requests[1].body), { name: "standalone", type: 11 });
    assert.equal((await tool("create_thread", { channel_id: "11", name: "  " })).isError, true);
    assert.equal(requests.length, 2);
  }));

test("finds members across bot servers and formats mention syntax", () =>
  withToken(async ({ tool }) => {
    requests = [];
    const { content } = await tool("find_member", { query: " ale ", limit: 5 });
    assert.equal(content[0].text, "<@21> Alex Ops / Alex (alex) in Workspace\n<@22> alexbot [bot] in Workspace");
    assert.equal(requests[1].url, "/guilds/9/members/search?query=ale&limit=5");
    assert.equal((await tool("find_member", { query: "nobody" })).content[0].text, 'No members starting with "nobody".');
  }));

test("shows server layout with roles, display order, and category sync", () =>
  withToken(async ({ tool }) => {
    const { content } = await tool("get_server_layout", {});
    assert.equal(content[0].text, [
      "Server Workspace (9)",
      "Roles, highest first:",
      "  30 Mods: ADMINISTRATOR",
      "  9 @everyone: VIEW_CHANNEL, SEND_MESSAGES",
      "Channels:",
      "  12 [voice, position 0] voice (0 permission overwrite(s))",
      "  10 [category, position 0] Team (1 permission overwrite(s))",
      "    11 [text, position 1] #general (synced with category)",
      "    15 [voice, position 0] lounge (0 permission overwrite(s))",
    ].join("\n"));
    assert.match((await tool("get_server_layout", { guild_id: "8" })).content[0].text, /not in server 8/);
  }));

test("shows channel permission overwrites with role and member names", () =>
  withToken(async ({ tool }) => {
    const { content } = await tool("get_channel_permissions", { channel_id: "11" });
    assert.equal(content[0].text, [
      "Permission overwrites in #general. It is not synced with category Team.",
      "role @everyone (9): deny VIEW_CHANNEL",
      "member Alex Ops (21): allow VIEW_CHANNEL, SEND_MESSAGES",
    ].join("\n"));
  }));

test("creates channels by type name and rejects unknown types without calling Discord", () =>
  withToken(async ({ tool }) => {
    requests = [];
    const { content } = await tool("create_channel", { guild_id: "9", name: " news ", type: "announcement", parent_id: "10" });
    assert.equal(content[0].text, "Channel created: 99 (#news).");
    assert.equal(requests[0].url, "/guilds/9/channels");
    assert.deepEqual(JSON.parse(requests[0].body), { name: "news", type: 5, parent_id: "10" });
    requests = [];
    assert.match((await tool("create_channel", { guild_id: "9", name: "x", type: "dm" })).content[0].text, /Unknown channel type/);
    assert.equal(requests.length, 0);
  }));

test("edits channels, moves them out of a category, and syncs category permissions", () =>
  withToken(async ({ tool }) => {
    requests = [];
    await tool("edit_channel", { channel_id: "11", name: " renamed ", parent_id: null, position: 2 });
    assert.deepEqual(JSON.parse(requests[0].body), { name: "renamed", parent_id: null, position: 2 });
    requests = [];
    await tool("edit_channel", { channel_id: "11", sync_permissions: true });
    const patch = requests.find(({ method }) => method === "PATCH");
    assert.equal(patch.url, "/channels/11");
    assert.deepEqual(JSON.parse(patch.body), { permission_overwrites: [HIDDEN_FROM_EVERYONE] });
    requests = [];
    assert.match((await tool("edit_channel", { channel_id: "11" })).content[0].text, /Nothing to change/);
    assert.match((await tool("edit_channel", { channel_id: "10", sync_permissions: true })).content[0].text, /not in one/);
    assert.ok(!requests.some(({ method }) => method === "PATCH"));
  }));

test("labels bot writes in the audit log with the MCP client, but not reads or webhook posts", () =>
  withToken(async ({ rpc, tool }) => {
    await rpc("initialize", { protocolVersion: "2025-06-18", clientInfo: { name: "claude-code", version: "2.0" } });
    requests = [];
    await tool("send_message", { channel_id: "11", content: "hi", send_as: "21" });
    await tool("delete_channel", { channel_id: "11" });
    const reasons = requests.map(({ method, url, auditReason }) => `${method} ${url.split("?")[0]} ${auditReason}`);
    assert.ok(reasons.includes("POST /channels/11/webhooks discord-mcp%20via%20Claude"));
    assert.ok(reasons.includes("DELETE /channels/11 discord-mcp%20via%20Claude"));
    assert.ok(reasons.includes("GET /channels/11 undefined"));
    assert.ok(reasons.includes("POST /webhooks/99/new-token undefined"));
  }));

test("deletes a channel", () =>
  withToken(async ({ tool }) => {
    requests = [];
    assert.equal((await tool("delete_channel", { channel_id: "11" })).content[0].text, "Channel deleted: 11 (#general).");
    assert.equal(requests[0].method, "DELETE");
  }));

test("merges permission changes into the current overwrite and removes empty overwrites", () =>
  withToken(async ({ tool }) => {
    requests = [];
    const role = await tool("set_channel_permissions", { channel_id: "11", target_id: "9", allow: ["SEND_MESSAGES"], reset: ["VIEW_CHANNEL"] });
    assert.equal(role.content[0].text, "Permissions for role @everyone (9) in #general: allow SEND_MESSAGES.");
    const put = requests.find(({ method }) => method === "PUT");
    assert.equal(put.url, "/channels/11/permissions/9");
    assert.deepEqual(JSON.parse(put.body), { type: 0, allow: "2048", deny: "0" });
    requests = [];
    const member = await tool("set_channel_permissions", { channel_id: "11", target_id: "21", deny: ["SEND_MESSAGES"] });
    assert.equal(member.content[0].text, "Permissions for member Alex Ops (21) in #general: allow VIEW_CHANNEL; deny SEND_MESSAGES.");
    assert.deepEqual(JSON.parse(requests.find(({ method }) => method === "PUT").body), { type: 1, allow: "1024", deny: "2048" });
    requests = [];
    const removed = await tool("set_channel_permissions", { channel_id: "11", target_id: "21", reset: ["VIEW_CHANNEL", "SEND_MESSAGES"] });
    assert.match(removed.content[0].text, /^Removed the overwrite for member Alex Ops/);
    assert.ok(requests.some(({ method, url }) => method === "DELETE" && url === "/channels/11/permissions/21"));
  }));

test("rejects unknown, repeated, or missing permissions without calling Discord", () =>
  withToken(async ({ tool }) => {
    requests = [];
    for (const [args, error] of [
      [{ allow: ["FLY"] }, /Unknown permission: FLY/],
      [{ allow: ["VIEW_CHANNEL"], deny: ["VIEW_CHANNEL"] }, /more than one list: VIEW_CHANNEL/],
      [{}, /Nothing to change/],
    ]) {
      const result = await tool("set_channel_permissions", { channel_id: "11", target_id: "9", ...args });
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, error);
    }
    assert.equal(requests.length, 0);
  }));

test("retries after a 429 rate limit", () =>
  withToken(async ({ tool }) => {
    const result = await tool("read_messages", { channel_id: "429" });
    assert.equal(result.isError, undefined);
  }));

test("surfaces Discord API errors", () =>
  withToken(async ({ tool }) => {
    const result = await tool("read_messages", { channel_id: "403" });
    assert.equal(result.isError, true);
    assert.equal(result.content[0].text, "Discord returned 403: Missing Access");
  }));
