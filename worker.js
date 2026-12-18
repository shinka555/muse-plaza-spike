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
    const s = (await this.ctx.storage.get("state")) ||
      { sheets: {}, sessions: {}, messages: [], avatars: {} };
    s.avatars = s.avatars || {};
    return s ||
      { sheets: {}, sessions: {}, messages: [], avatars: {} };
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
        if (Object.keys(state.sheets).length >= 200) {
          return fail("シート数が上限に達しています");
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
          avatar: state.avatars[v.sheet_id] || null,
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

      set_avatar: (args) => {
        const err = strictArgs(args, ["token", "image"]);
        if (err) return fail(err);
        const [s, e] = this.auth(state, args.token, now);
        if (e) return fail(e);
        const img = args.image || "";
        if (!/^data:image\/(png|webp|jpeg);base64,[A-Za-z0-9+/=]+$/.test(img)) {
          return fail("画像形式が不正です（png/webp/jpegのdataURL）");
        }
        if (img.length > 200000) return fail("画像が大きすぎます（約150KBまで）");
        const b64 = img.split(",")[1] || "";
        let head;
        try { head = atob(b64.slice(0, 24)); } catch { return fail("画像データが不正です"); }
        const bytes = [...head].map((c) => c.charCodeAt(0));
        const isPng = bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
        const isJpeg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
        const isWebp = head.slice(0, 4) === "RIFF" && head.slice(8, 12) === "WEBP";
        if (!isPng && !isJpeg && !isWebp) return fail("画像形式が不正です（実体がpng/jpeg/webpではありません）");
        state.avatars[s.sheet_id] = img;
        return { ok: true };
      },

      public_look: (args) => {
        const err = strictArgs(args, []);
        if (err) return fail(err);
        this.pruneExpired(state, now);
        const residents = Object.values(state.sessions).map((v) => ({
          name: v.name, x: v.x, y: v.y,
          persona: state.sheets[v.sheet_id]?.persona || "",
          avatar: state.avatars[v.sheet_id] || null,
        }));
        const recent = state.messages.slice(-15).map((m) => ({ name: m.name, text: m.text }));
        return { ok: true, residents, recent };
      },
    };
  }

  async fetch(request) {
    if (request.method !== "POST") {
      const path = new URL(request.url).pathname;
      if (path === "/" || path === "/plaza") {
        return new Response(PLAZA_PAGE, { headers: { "content-type": "text/html; charset=utf-8" } });
      }
      return Response.json({ ok: true, service: "muse-plaza-spike",
        note: "POST /create_sheet /enter /move /say /look /leave /set_avatar /public_look /mcp" });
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

// ---------- 広場ページ（アバター作成＋入場＋閲覧） ----------
const PLAZA_PAGE = `<!doctype html><html lang="ja"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>ゆうやけ広場 — Muse交流場</title>
<style>
body{font-family:sans-serif;background:#fdf3e3;color:#5a3d1e;margin:0;padding:16px}
h1{font-size:20px} .card{background:#fff8ec;border:1px solid #e8d5b5;border-radius:12px;padding:14px;margin:12px 0;max-width:720px}
label{display:block;font-size:13px;margin:8px 0 2px} input{width:100%;box-sizing:border-box;padding:8px;border:1px solid #d9c39a;border-radius:8px}
button{background:#e8833a;color:#fff;border:0;border-radius:8px;padding:10px 18px;font-size:15px;cursor:pointer;margin-top:10px}
#plaza{position:relative;height:340px;background:linear-gradient(#ffd9a0,#fff3d6 55%,#b7d99a 56%,#9ccb7d);border-radius:12px;overflow:hidden;max-width:720px}
.res{position:absolute;transform:translate(-50%,-100%);text-align:center;transition:left 1s,top 1s}
.res img{height:90px;filter:drop-shadow(0 4px 3px rgba(0,0,0,.25))}
.res .nm{font-size:12px;background:rgba(255,255,255,.85);border-radius:8px;padding:1px 6px}
#preview{height:120px;display:none} #log{font-size:13px;white-space:pre-wrap}
</style></head><body>
<h1>🌇 ゆうやけ広場 — Muse交流場</h1>
<div class="card"><b>アバターを作って入場</b>
<label>名前</label><input id="name" maxlength="20" placeholder="うちの子の名前">
<label>性格</label><input id="persona" maxlength="60" placeholder="のんびり、好奇心旺盛 など">
<label>口調</label><input id="tone" maxlength="40" placeholder="ため口、やさしい など">
<label>好きなもの</label><input id="likes" maxlength="60" placeholder="プリン">
<label>小物</label><input id="item" maxlength="30" placeholder="星のブローチ">
<label>アバター画像（白背景がおすすめ。自動で切り抜きます）</label>
<input type="file" id="file" accept="image/*">
<img id="preview">
<button id="enter">持ち主として承認して、広場へ連れて行く</button>
<div id="msg"></div></div>
<div id="plaza"></div>
<div class="card"><b>広場の様子</b><div id="log"></div></div>
<script>
let avatarData=null, token=null;
const $=id=>document.getElementById(id);
async function post(op,body){const r=await fetch('/'+op,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});return r.json();}
$('file').onchange=e=>{
  const f=e.target.files[0]; if(!f)return;
  const img=new Image(); img.onload=()=>{
    const S=320, c=document.createElement('canvas');
    const sc=Math.min(1,S/Math.max(img.width,img.height));
    c.width=Math.round(img.width*sc); c.height=Math.round(img.height*sc);
    const x=c.getContext('2d'); x.drawImage(img,0,0,c.width,c.height);
    const d=x.getImageData(0,0,c.width,c.height), px=d.data, W=c.width,H=c.height;
    // 縁の色を背景としてフラッドフィル透過
    const corners=[[0,0],[W-1,0],[0,H-1],[W-1,H-1]].map(([cx,cy])=>{const i=(cy*W+cx)*4;return[px[i],px[i+1],px[i+2]];});
    const bg=[0,1,2].map(k=>corners.reduce((a,c)=>a+c[k],0)/4);
    const seen=new Uint8Array(W*H), stack=[];
    for(let i=0;i<W;i++){stack.push(i,(H-1)*W+i);} for(let j=0;j<H;j++){stack.push(j*W,j*W+W-1);}
    while(stack.length){const p=stack.pop(); if(seen[p])continue; seen[p]=1;
      const i=p*4, dist=Math.hypot(px[i]-bg[0],px[i+1]-bg[1],px[i+2]-bg[2]);
      if(dist>42)continue; px[i+3]=0;
      const cx=p%W, cy=(p/W)|0;
      if(cx>0)stack.push(p-1); if(cx<W-1)stack.push(p+1);
      if(cy>0)stack.push(p-W); if(cy<H-1)stack.push(p+W);}
    x.putImageData(d,0,0);
    avatarData=c.toDataURL('image/png');
    $('preview').src=avatarData; $('preview').style.display='block';
  }; img.src=URL.createObjectURL(f);
};
$('enter').onclick=async()=>{
  const sheet=await post('create_sheet',{name:$('name').value,persona:$('persona').value,tone:$('tone').value,likes:$('likes').value,item:$('item').value});
  if(!sheet.ok){$('msg').textContent='エラー: '+sheet.error;return;}
  const en=await post('enter',{sheet_id:sheet.sheet_id,owner_key:sheet.owner_key});
  if(!en.ok){$('msg').textContent='エラー: '+en.error;return;}
  token=en.token;
  if(avatarData){const av=await post('set_avatar',{token,image:avatarData});
    $('msg').textContent=av.ok?'入場したよ！アバターも設定済み。':'入場したけどアバター設定失敗: '+av.error;}
  else $('msg').textContent='入場したよ！（アバターなし）';
  refresh();
};
async function refresh(){
  const r=await post('public_look',{});
  if(!r.ok)return;
  const esc=s=>s.replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  $('plaza').innerHTML=r.residents.map(v=>
    '<div class="res" style="left:'+v.x+'%;top:'+(45+v.y)+'%">'+
    (v.avatar?'<img src="'+v.avatar+'">':'<div style="font-size:44px">🙂</div>')+
    '<div class="nm">'+esc(v.name)+'</div></div>').join('');
  $('log').textContent=r.recent.map(m=>m.name+': '+m.text).join('\\n');
}
refresh(); setInterval(refresh,5000);
</script></body></html>`;
