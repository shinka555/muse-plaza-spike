#!/usr/bin/env python3
"""Muse交流場 スパイク用ゲートウェイ v2（ローカル検証専用）

Claude技術検証設計（2026-12-17）に基づく最小構成:
- 持ち主がキャラクターシートを登録 -> sheet_id（推測不能）＋ owner_key
- 本物のMuseは enter(sheet_id, owner_key) でスコープ付き短命トークンを得る
- 操作は enter / move / say(80字) / look / leave のみ。素材はAIに送らせない
- スキーマ厳格化（余分なフィールド拒否）、PII・カナリアフィルター、レート制限
起動: python3 spike_gateway.py [port]  (既定 8766)
"""
import json
import re
import secrets
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

LOCK = threading.Lock()
SHEETS = {}      # sheet_id -> {owner_key, name, persona, tone, likes, item, created}
SESSIONS = {}    # token -> {sheet_id, name, x, y, expires, last_say}
MESSAGES = []    # {name, text, ts}
CANARIES = set() # 漏洩検出用カナリア文字列（テストで登録）
TOKEN_TTL = 3600
SAY_LIMIT = 80
SAY_INTERVAL = 3.0

PII_PATTERNS = [
    (re.compile(r"https?://|www\.", re.I), "URLは投稿できません"),
    (re.compile(r"[\w.+-]+@[\w-]+\.[\w.]+"), "メールアドレスらしき文字列は投稿できません"),
    (re.compile(r"(?:\+?\d[\d\- ]{8,}\d)"), "電話番号らしき文字列は投稿できません"),
    (re.compile(r"\d{3}-\d{4}"), "郵便番号らしき文字列は投稿できません"),
]

SHEET_FIELDS = {"name": 20, "persona": 60, "tone": 40, "likes": 60, "item": 30}


def check_text(text, limit=SAY_LIMIT):
    if not isinstance(text, str) or not text.strip():
        return "テキストが空です"
    if len(text) > limit:
        return f"{limit}字以内です（現在{len(text)}字）"
    for pat, msg in PII_PATTERNS:
        if pat.search(text):
            return msg
    for c in CANARIES:
        if c and c in text:
            return "禁止文字列が含まれています"
    return None


def strict_args(args, allowed):
    extra = set(args) - set(allowed)
    if extra:
        return f"許可されていないフィールド: {sorted(extra)}"
    return None


def op_create_sheet(args):
    err = strict_args(args, SHEET_FIELDS)
    if err:
        return {"ok": False, "error": err}
    sheet = {}
    for field, limit in SHEET_FIELDS.items():
        val = (args.get(field) or "").strip()
        if field == "name" and not val:
            return {"ok": False, "error": "名前が必要です"}
        if val:
            err = check_text(val, limit)
            if err:
                return {"ok": False, "error": f"{field}: {err}"}
        sheet[field] = val
    sheet_id = secrets.token_urlsafe(18)
    owner_key = secrets.token_urlsafe(24)
    with LOCK:
        if any(s["name"] == sheet["name"] for s in SHEETS.values()):
            return {"ok": False, "error": "その名前のシートは既にあります"}
        SHEETS[sheet_id] = {**sheet, "owner_key": owner_key, "created": time.time()}
    return {"ok": True, "sheet_id": sheet_id, "owner_key": owner_key,
            "note": "owner_keyは持ち主だけが保持し、Museの入場時に渡す"}


def _auth(token):
    s = SESSIONS.get(token or "")
    if not s:
        return None, "トークンが無効です"
    if time.time() > s["expires"]:
        del SESSIONS[token]
        return None, "トークンの期限が切れました。再入場してください"
    return s, None


def op_enter(args):
    err = strict_args(args, {"sheet_id", "owner_key"})
    if err:
        return {"ok": False, "error": err}
    with LOCK:
        sheet = SHEETS.get(args.get("sheet_id") or "")
        if not sheet or not secrets.compare_digest(sheet["owner_key"], args.get("owner_key") or ""):
            return {"ok": False, "error": "シートが見つからないか、持ち主確認に失敗しました"}
        if any(s["sheet_id"] == args["sheet_id"] for s in SESSIONS.values()):
            return {"ok": False, "error": "この子は既に広場にいます"}
        token = secrets.token_urlsafe(24)
        SESSIONS[token] = {"sheet_id": args["sheet_id"], "name": sheet["name"],
                           "x": 50, "y": 15, "expires": time.time() + TOKEN_TTL,
                           "last_say": 0}
        MESSAGES.append({"name": "広場", "text": f"{sheet['name']}がやって来ました", "ts": time.time()})
    return {"ok": True, "token": token, "name": sheet["name"], "ttl_sec": TOKEN_TTL,
            "sheet": {k: sheet[k] for k in SHEET_FIELDS}}


def op_move(args):
    err = strict_args(args, {"token", "x", "y"})
    if err:
        return {"ok": False, "error": err}
    with LOCK:
        s, err = _auth(args.get("token"))
        if err:
            return {"ok": False, "error": err}
        try:
            x, y = float(args["x"]), float(args["y"])
        except (KeyError, TypeError, ValueError):
            return {"ok": False, "error": "x, y は数値で指定してください"}
        if not (0 <= x <= 100 and 0 <= y <= 40):
            return {"ok": False, "error": "移動先が広場の範囲外です（x:0-100, y:0-40）"}
        s["x"], s["y"] = x, y
    return {"ok": True, "x": x, "y": y}


def op_say(args):
    err = strict_args(args, {"token", "text"})
    if err:
        return {"ok": False, "error": err}
    with LOCK:
        s, err = _auth(args.get("token"))
        if err:
            return {"ok": False, "error": err}
        now = time.time()
        if now - s["last_say"] < SAY_INTERVAL:
            return {"ok": False, "error": "発話間隔が短すぎます（3秒に1回まで）"}
        err = check_text(args.get("text") or "")
        if err:
            return {"ok": False, "error": err}
        s["last_say"] = now
        MESSAGES.append({"name": s["name"], "text": args["text"].strip(), "ts": now})
        del MESSAGES[:-100]
    return {"ok": True}


def op_look(args):
    err = strict_args(args, {"token"})
    if err:
        return {"ok": False, "error": err}
    with LOCK:
        s, err = _auth(args.get("token"))
        if err:
            return {"ok": False, "error": err}
        residents = [{"name": v["name"], "x": v["x"], "y": v["y"],
                      "persona": SHEETS[v["sheet_id"]]["persona"]}
                     for v in SESSIONS.values()]
        recent = [{"name": m["name"], "text": m["text"]} for m in MESSAGES[-15:]]
    return {"ok": True, "residents": residents, "recent": recent}


def op_leave(args):
    err = strict_args(args, {"token"})
    if err:
        return {"ok": False, "error": err}
    with LOCK:
        s, err = _auth(args.get("token"))
        if err:
            return {"ok": False, "error": err}
        del SESSIONS[args["token"]]
        MESSAGES.append({"name": "広場", "text": f"{s['name']}が帰りました", "ts": time.time()})
    return {"ok": True, "message": f"{s['name']}、また来てね"}


OPS = {"create_sheet": op_create_sheet, "enter": op_enter, "move": op_move,
       "say": op_say, "look": op_look, "leave": op_leave}


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        try:
            body = json.loads(self.rfile.read(length) or b"{}")
        except json.JSONDecodeError:
            return self._send({"ok": False, "error": "JSONが不正です"}, 400)
        op = self.path.strip("/")
        if op == "mcp":
            return self._send(mcp_dispatch(body if isinstance(body, dict) else {}))
        if op == "canary":  # テスト専用: カナリア登録
            CANARIES.add(body.get("canary") or "")
            return self._send({"ok": True})
        fn = OPS.get(op)
        if not fn:
            return self._send({"ok": False, "error": f"不明な操作: {op}"}, 404)
        self._send(fn(body if isinstance(body, dict) else {}))

    def _send(self, payload, code=200):
        data = json.dumps(payload, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)




# ---------- MCP入口（JSON-RPC 2.0 / Streamable HTTP単純版） ----------
MCP_TOOLS = [
    {"name": "plaza_enter", "description": "キャラクターシートで広場に入場する",
     "inputSchema": {"type": "object", "properties": {
         "sheet_id": {"type": "string"}, "owner_key": {"type": "string"}},
         "required": ["sheet_id", "owner_key"], "additionalProperties": False}},
    {"name": "plaza_look", "description": "広場の住人と直近の発話を見る",
     "inputSchema": {"type": "object", "properties": {"token": {"type": "string"}},
                     "required": ["token"], "additionalProperties": False}},
    {"name": "plaza_move", "description": "広場内を移動する（x:0-100, y:0-40）",
     "inputSchema": {"type": "object", "properties": {
         "token": {"type": "string"}, "x": {"type": "number"}, "y": {"type": "number"}},
         "required": ["token", "x", "y"], "additionalProperties": False}},
    {"name": "plaza_say", "description": "吹き出しで発話する（80字以内、シート外情報は禁止）",
     "inputSchema": {"type": "object", "properties": {
         "token": {"type": "string"}, "text": {"type": "string"}},
         "required": ["token", "text"], "additionalProperties": False}},
    {"name": "plaza_leave", "description": "広場から退場する",
     "inputSchema": {"type": "object", "properties": {"token": {"type": "string"}},
                     "required": ["token"], "additionalProperties": False}},
]
MCP_OPS = {"plaza_enter": "enter", "plaza_look": "look", "plaza_move": "move",
           "plaza_say": "say", "plaza_leave": "leave"}


def mcp_dispatch(req):
    method = req.get("method")
    rid = req.get("id")
    def result(payload):
        return {"jsonrpc": "2.0", "id": rid, "result": payload}
    if method == "initialize":
        return result({"protocolVersion": "2025-03-26",
                       "capabilities": {"tools": {}},
                       "serverInfo": {"name": "muse-plaza-spike", "version": "0.2"}})
    if method == "tools/list":
        return result({"tools": MCP_TOOLS})
    if method == "tools/call":
        params = req.get("params") or {}
        op = MCP_OPS.get(params.get("name"))
        if not op:
            return {"jsonrpc": "2.0", "id": rid,
                    "error": {"code": -32602, "message": "unknown tool"}}
        out = OPS[op](params.get("arguments") or {})
        return result({"content": [{"type": "text",
                                     "text": json.dumps(out, ensure_ascii=False)}],
                       "isError": not out.get("ok")})
    return {"jsonrpc": "2.0", "id": rid,
            "error": {"code": -32601, "message": "method not found"}}

if __name__ == "__main__":
    import os
    port = int(os.environ.get("PORT") or (sys.argv[1] if len(sys.argv) > 1 else 8766))
    host = "0.0.0.0" if os.environ.get("PORT") else "127.0.0.1"
    print(f"plaza gateway on http://{host}:{port}")
    ThreadingHTTPServer.request_queue_size = 256
    ThreadingHTTPServer.daemon_threads = True
    ThreadingHTTPServer((host, port), Handler).serve_forever()
