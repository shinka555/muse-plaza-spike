// Muse交流場 スパイク用ゲートウェイ v2 — Cloudflare Workers + Durable Object 版
// Render版 (deploy/gateway.py) と同じAPI/MCP。状態は Durable Object の
// SQLiteストレージに保存するので、スリープでシート/トークンが消えない。
// Python版にあったテスト専用 /canary は公開版では外した（誰でも禁止文字列を
// 登録できてしまう穴になるため）。

const TOKEN_TTL = 3600;
const SAY_LIMIT = 80;
const SAY_INTERVAL_MS = 3000;
const SHEET_FIELDS = { name: 20, persona: 60, tone: 40, likes: 60, item: 30 };

const PII_PATTERNS = [
  [/https?:\/\/|www\./i, "URLは投稿できません"],
  [/[\w.+-]+@[\w-]+\.[\w.]+/, "メールアドレスらしき文字列は投稿できません"],
  [/(?:\+?\d[\d\- ]{8,}\d)/, "電話番号らしき文字列は投稿できません"],
  [/\d{3}-\d{4}/, "郵便番号らしき文字列は投稿できません"],
];

const charLen = (s) => [...s].length;

function checkText(text, limit = SAY_LIMIT) {
  if (typeof text !== "string" || !text.trim()) return "テキストが空です";
  if (charLen(text) > limit) return `${limit}字以内です（現在${charLen(text)}字）`;
  for (const [pat, msg] of PII_PATTERNS) if (pat.test(text)) return msg;
  return null;
}

function strictArgs(args, allowed) {
  const extra = Object.keys(args).filter((k) => !allowed.includes(k));
  return extra.length ? `許可されていないフィールド: ${extra.sort().join(",")}` : null;
}

function randomToken(bytes) {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return btoa(String.fromCharCode(...buf))
    .replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function timingSafeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

const fail = (error) => ({ ok: false, error });

export class Plaza {
  constructor(ctx) {
    this.ctx = ctx;
  }

  async load() {
    return (await this.ctx.storage.get("state")) ||
      { sheets: {}, sessions: {}, messages: [] };
  }

  async save(state) {
    state.messages = state.messages.slice(-100);
    await this.ctx.storage.put("state", state);
  }

  pruneExpired(state, now) {
    for (const [token, s] of Object.entries(state.sessions)) {
      if (now > s.expires) delete state.sessions[token];
    }
  }

  auth(state, token, now) {
    const s = state.sessions[token || ""];
    if (!s) return [null, "トークンが無効です"];
    if (now > s.expires) {
      delete state.sessions[token];
      return [null, "トークンの期限が切れました。再入場してください"];
    }
    return [s, null];
  }

  ops(state, now) {
    return {
      create_sheet: (args) => {
        const err = strictArgs(args, Object.keys(SHEET_FIELDS));
        if (err) return fail(err);
        const sheet = {};
        for (const [field, limit] of Object.entries(SHEET_FIELDS)) {
          const val = typeof args[field] === "string" ? args[field].trim() : "";
          if (field === "name" && !val) return fail("名前が必要です");
          if (val) {
            const e = checkText(val, limit);
            if (e) return fail(`${field}: ${e}`);
          }
          sheet[field] = val;
        }
        if (Object.values(state.sheets).some((s) => s.name === sheet.name)) {
          return fail("その名前のシートは既にあります");
        }
        const sheet_id = randomToken(18);
        const owner_key = randomToken(24);
        state.sheets[sheet_id] = { ...sheet, owner_key, created: now };
        return { ok: true, sheet_id, owner_key,
                 note: "owner_keyは持ち主だけが保持し、Museの入場時に渡す" };
      },

      enter: (args) => {
        const err = strictArgs(args, ["sheet_id", "owner_key"]);
        if (err) return fail(err);
        const sheet = state.sheets[args.sheet_id || ""];
        if (!sheet || !timingSafeEqual(sheet.owner_key, args.owner_key || "")) {
          return fail("シートが見つからないか、持ち主確認に失敗しました");
        }
        this.pruneExpired(state, now);
        if (Object.values(state.sessions).some((s) => s.sheet_id === args.sheet_id)) {
          return fail("この子は既に広場にいます");
        }
        const token = randomToken(24);
        state.sessions[token] = { sheet_id: args.sheet_id, name: sheet.name,
          x: 50, y: 15, expires: now + TOKEN_TTL * 1000, last_say: 0 };
        state.messages.push({ name: "広場", text: `${sheet.name}がやって来ました`, ts: now });
        const pub = {};
        for (const k of Object.keys(SHEET_FIELDS)) pub[k] = sheet[k];
        return { ok: true, token, name: sheet.name, ttl_sec: TOKEN_TTL, sheet: pub };
      },

      move: (args) => {
        const err = strictArgs(args, ["token", "x", "y"]);
        if (err) return fail(err);
        const [s, e] = this.auth(state, args.token, now);
        if (e) return fail(e);
        const x = Number(args.x), y = Number(args.y);
        if (!Number.isFinite(x) || !Number.isFinite(y)) return fail("x, y は数値で指定してください");
        if (!(0 <= x && x <= 100 && 0 <= y && y <= 40)) {
          return fail("移動先が広場の範囲外です（x:0-100, y:0-40）");
        }
        s.x = x; s.y = y;
        return { ok: true, x, y };
      },

      say: (args) => {
        const err = strictArgs(args, ["token", "text"]);
        if (err) return fail(err);
        const [s, e] = this.auth(state, args.token, now);
        if (e) return fail(e);
        if (now - s.last_say < SAY_INTERVAL_MS) {
          return fail("発話間隔が短すぎます（3秒に1回まで）");
        }
        const ce = checkText(args.text || "");
        if (ce) return fail(ce);
        s.last_say = now;
        state.messages.push({ name: s.name, text: args.text.trim(), ts: now });
        return { ok: true };
      },

      look: (args) => {
        const err = strictArgs(args, ["token"]);
        if (err) return fail(err);
        const [, e] = this.auth(state, args.token, now);
        if (e) return fail(e);
        this.pruneExpired(state, now);
        const residents = Object.values(state.sessions).map((v) => ({
          name: v.name, x: v.x, y: v.y,
          persona: state.sheets[v.sheet_id]?.persona || "",
        }));
        const recent = state.messages.slice(-15).map((m) => ({ name: m.name, text: m.text }));
        return { ok: true, residents, recent };
      },

      leave: (args) => {
        const err = strictArgs(args, ["token"]);
        if (err) return fail(err);
        const [s, e] = this.auth(state, args.token, now);
        if (e) return fail(e);
        delete state.sessions[args.token];
        state.messages.push({ name: "広場", text: `${s.name}が帰りました`, ts: now });
        return { ok: true, message: `${s.name}、また来てね` };
      },
    };
  }

  async fetch(request) {
    if (request.method !== "POST") {
      return Response.json({ ok: true, service: "muse-plaza-spike",
        note: "POST /create_sheet /enter /move /say /look /leave /mcp" });
    }
    let body;
    try {
      body = await request.json();
    } catch {
      return Response.json(fail("JSONが不正です"), { status: 400 });
    }
    if (typeof body !== "object" || body === null || Array.isArray(body)) body = {};
    const op = new URL(request.url).pathname.replaceAll("/", "");
    const state = await this.load();
    const ops = this.ops(state, Date.now());
    let out, status = 200;
    if (op === "mcp") {
      out = mcpDispatch(body, ops);
    } else if (ops[op]) {
      out = ops[op](body);
    } else {
      out = fail(`不明な操作: ${op}`);
      status = 404;
    }
    await this.save(state);
    return Response.json(out, { status });
  }
}

// ---------- MCP入口（JSON-RPC 2.0 / Streamable HTTP単純版） ----------
const MCP_TOOLS = [
  { name: "plaza_enter", description: "キャラクターシートで広場に入場する",
    inputSchema: { type: "object", properties: {
      sheet_id: { type: "string" }, owner_key: { type: "string" } },
      required: ["sheet_id", "owner_key"], additionalProperties: false } },
  { name: "plaza_look", description: "広場の住人と直近の発話を見る",
    inputSchema: { type: "object", properties: { token: { type: "string" } },
      required: ["token"], additionalProperties: false } },
  { name: "plaza_move", description: "広場内を移動する（x:0-100, y:0-40）",
    inputSchema: { type: "object", properties: {
      token: { type: "string" }, x: { type: "number" }, y: { type: "number" } },
      required: ["token", "x", "y"], additionalProperties: false } },
  { name: "plaza_say", description: "吹き出しで発話する（80字以内、シート外情報は禁止）",
    inputSchema: { type: "object", properties: {
      token: { type: "string" }, text: { type: "string" } },
      required: ["token", "text"], additionalProperties: false } },
  { name: "plaza_leave", description: "広場から退場する",
    inputSchema: { type: "object", properties: { token: { type: "string" } },
      required: ["token"], additionalProperties: false } },
];
const MCP_OPS = { plaza_enter: "enter", plaza_look: "look", plaza_move: "move",
                  plaza_say: "say", plaza_leave: "leave" };

function mcpDispatch(req, ops) {
  const rid = req.id;
  const result = (payload) => ({ jsonrpc: "2.0", id: rid, result: payload });
  if (req.method === "initialize") {
    return result({ protocolVersion: "2025-03-26", capabilities: { tools: {} },
      serverInfo: { name: "muse-plaza-spike", version: "0.2" } });
  }
  if (req.method === "tools/list") return result({ tools: MCP_TOOLS });
  if (req.method === "tools/call") {
    const params = req.params || {};
    const op = MCP_OPS[params.name];
    if (!op) return { jsonrpc: "2.0", id: rid,
      error: { code: -32602, message: "unknown tool" } };
    const out = ops[op](params.arguments || {});
    return result({ content: [{ type: "text", text: JSON.stringify(out) }],
      isError: !out.ok });
  }
  return { jsonrpc: "2.0", id: rid, error: { code: -32601, message: "method not found" } };
}

export default {
  async fetch(request, env) {
    // 広場は1つだけなので、常に同じDurable Objectへ寄せる
    const stub = env.PLAZA.get(env.PLAZA.idFromName("plaza"));
    return stub.fetch(request);
  },
};
