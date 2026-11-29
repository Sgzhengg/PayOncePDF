// 运维看板 Basic Auth + 公开 API 的跨域（CORS）统一处理。
// 参考 E:/grabber/site/functions/_middleware.ts（已实测的同源做法）：
//   - /ops 与 /api/ops/* 走 Basic Auth（用户名固定 payoncepdf，密码来自 Pages secret OPS_PASSWORD）
//   - 未配置 OPS_PASSWORD 时返回 503 fail-closed：看板不可用，但静态站与公开 API 不受影响
//   - Tauri 的 http://tauri.localhost 发 JSON 会先 OPTIONS 预检，CORS 必须先于鉴权
//     （PayOncePDF 激活服务上线后 /api/activate 等公开端点直接受益于此）

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "content-type, authorization",
  "Access-Control-Max-Age": "86400",
};

interface EnvLike {
  OPS_PASSWORD?: string;
}

function withCors(res: Response): Response {
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries(CORS_HEADERS)) headers.set(k, v);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

function unauthorized(): Response {
  return new Response("Authentication required", {
    status: 401,
    headers: { "WWW-Authenticate": 'Basic realm="PayOncePDF Ops", charset="UTF-8"' },
  });
}

export const onRequest: PagesFunction<EnvLike> = async (context) => {
  const url = new URL(context.request.url);
  // 公开 API（/api/health、/api/status、/api/probe/*、未来的 /api/activate）需要跨域；
  // /api/ops/* 只由同源的 /ops 调用，不放宽 CORS，避免后台接口被任意网页跨域调用。
  const isPublicApi =
    url.pathname.startsWith("/api/") &&
    !url.pathname.startsWith("/api/ops/");

  // 预检先于鉴权：浏览器发 OPTIONS 时不会带 Authorization 头。
  if (isPublicApi && context.request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  const guarded =
    url.pathname === "/ops" ||
    url.pathname === "/ops/" ||
    url.pathname === "/ops.html" ||
    url.pathname.startsWith("/api/ops/");

  if (!guarded) {
    const res = await context.next();
    return isPublicApi ? withCors(res) : res;
  }

  const pass = context.env.OPS_PASSWORD;
  if (!pass) return new Response("ops disabled: missing OPS_PASSWORD", { status: 503 });

  const auth = context.request.headers.get("authorization") ?? "";
  let ok = false;
  if (auth.startsWith("Basic ")) {
    try {
      const decoded = atob(auth.slice(6));
      const i = decoded.indexOf(":");
      const user = decoded.slice(0, i);
      const pwd = decoded.slice(i + 1);
      ok = user === "payoncepdf" && pwd === pass;
    } catch {
      /* fall through */
    }
  }
  if (!ok) return unauthorized();

  const res = await context.next();
  return isPublicApi ? withCors(res) : res;
};
