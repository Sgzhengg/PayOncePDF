// POST /api/ops/order-create —— 建单/发码（对齐 Grabber 后台的 createOrders）。
// 用途语义（Grabber 同款）：
//   正式收款 = 单张真实订单（计入收入 formal=1，可填邮箱，可按「已收款」勾选决定 paid/pending）；
//   测试/友情赠送/投诉补偿/渠道批发/其他 = 批量生成已支付订单号交付给对方，
//   凭「订单号 + 机器码」在应用内激活；金额记 0、formal=0 不计入收入统计、无邮箱，用途留痕靠 note。
// 订单号格式：P + 12 位大写十六进制（Grabber 为 G 前缀，此处沿用同构命名）。
import type { Env } from "../_lib/ops_core";
import { json } from "../_lib/ops_core";

const PURPOSES = new Set(["正式收款", "测试", "友情赠送", "投诉补偿", "渠道批发", "其他"]);
const PLAN_PRICE_CENTS: Record<string, number> = { personal: 3900 };

function newOrderId(): string {
  const hex = crypto.randomUUID().replace(/-/g, "").slice(0, 12).toUpperCase();
  return "P" + hex;
}

export const onRequestPost: PagesFunction<Env> = async ({ env, request }) => {
  let body: { purpose?: string; email?: string; plan?: string; count?: number; paid?: boolean };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return json({ error: "invalid json" }, 400);
  }
  const purpose = (body.purpose ?? "正式收款").trim();
  if (!PURPOSES.has(purpose)) return json({ error: "purpose 必须是 " + [...PURPOSES].join("/") }, 400);
  if ((body.plan ?? "personal") !== "personal") return json({ error: "未知套餐" }, 400);
  const plan = "personal";
  const now = Date.now();
  const ua = request.headers.get("user-agent") ?? "";
  const ip = request.headers.get("cf-connecting-ip") ?? "";

  const ids: string[] = [];

  if (purpose === "正式收款") {
    // 单笔真实订单：可填邮箱、可待支付
    const email = (body.email ?? "").trim();
    if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return json({ error: "邮箱格式不正确" }, 400);
    const paid = body.paid === true;
    const id = newOrderId();
    await env.OPS_DB
      .prepare(
        "INSERT INTO orders (id, provider, provider_ref, email, plan, amount_cents, currency, status, seats, created_at, paid_at, note, formal) " +
          "VALUES (?1, 'manual', NULL, ?2, ?3, ?4, 'USD', ?5, 3, ?6, ?7, ?8, 1)"
      )
      .bind(id, email || null, plan, PLAN_PRICE_CENTS[plan], paid ? "paid" : "pending", now, paid ? now : null, purpose)
      .run();
    ids.push(id);
    await env.OPS_DB
      .prepare("INSERT INTO events (kind, ref, detail, ip, ua, at) VALUES ('ops_order_create', ?1, ?2, ?3, ?4, ?5)")
      .bind(id, `正式收款 · ${plan} · ${paid ? "已收款" : "待支付"}${email ? " · " + email : ""}`, ip, ua, now)
      .run();
    return json({ ok: true, ids });
  }

  // 非收款用途：批量 1-200，全部直接生成已支付订单（金额 0、formal=0、无邮箱）
  const count = Math.min(Math.max(parseInt(String(body.count ?? "10"), 10) || 10, 1), 200);
  const finalIds = Array.from({ length: count }, newOrderId);
  const stmt = env.OPS_DB.prepare(
    "INSERT INTO orders (id, provider, provider_ref, email, plan, amount_cents, currency, status, seats, created_at, paid_at, note, formal) " +
      "VALUES (?1, 'gift', NULL, NULL, ?2, 0, 'USD', 'paid', 3, ?3, ?3, ?4, 0)"
  );
  await env.OPS_DB.batch(finalIds.map((id) => stmt.bind(id, plan, now, purpose)));
  await env.OPS_DB
    .prepare("INSERT INTO events (kind, ref, detail, ip, ua, at) VALUES ('ops_order_create', NULL, ?1, ?2, ?3, ?4)")
    .bind(`${purpose} · 批量 ${count} 张（formal=0，不计收入）`, ip, ua, now)
    .run();
  return json({ ok: true, ids: finalIds });
};
