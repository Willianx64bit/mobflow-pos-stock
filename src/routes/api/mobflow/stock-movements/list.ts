import { createFileRoute } from "@tanstack/react-router";
import { beginAuthenticatedTransaction, jsonError } from "@/lib/server/mobflow-auth";
import { releaseTransaction } from "@/lib/server/neon";

type StockMovementRow = {
  id: string;
  operationId: string;
  date: string;
  type: string;
  productId: string | null;
  productCode: string | null;
  productName: string;
  unit: string;
  quantity: string;
  totalValue: string;
  stockBefore: string | null;
  stockAfter: string | null;
  delta: string;
  operator: string | null;
  details: string | null;
};

type MovementCursor = { date: string; id: string };
const allowedOperations = new Set([
  "registration", "sale", "transfer", "writeoff", "adjustment",
  "manual_adjustment", "receiving", "receipt", "entry",
]);

function parseCursor(value: string | null): MovementCursor | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as Record<string, unknown>;
    if (typeof parsed["date"] !== "string" || !Number.isFinite(Date.parse(parsed["date"])) ||
        typeof parsed["id"] !== "string" || !parsed["id"] || parsed["id"].length > 160) return null;
    return { date: parsed["date"], id: parsed["id"] };
  } catch {
    return null;
  }
}

export const Route = createFileRoute("/api/mobflow/stock-movements/list")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        let transaction: Awaited<ReturnType<typeof beginAuthenticatedTransaction>> | null = null;
        try {
          const url = new URL(request.url);
          const rawLimit = url.searchParams.get("limit") ?? "50";
          if (!/^\d+$/.test(rawLimit) || Number(rawLimit) < 1 || Number(rawLimit) > 50) {
            return Response.json({ ok: false, error: "Limite inválido. O máximo por consulta é 50." }, { status: 400 });
          }
          const operation = url.searchParams.get("operation");
          const direction = url.searchParams.get("direction");
          const search = (url.searchParams.get("q") ?? "").trim().slice(0, 100);
          const fromDate = url.searchParams.get("from");
          const toDate = url.searchParams.get("to");
          const cursorValue = url.searchParams.get("cursor");
          const cursor = parseCursor(cursorValue);
          if (cursorValue && !cursor) {
            return Response.json({ ok: false, error: "Cursor de paginação inválido." }, { status: 400 });
          }
          if (operation && !allowedOperations.has(operation)) {
            return Response.json({ ok: false, error: "Filtro de operação inválido." }, { status: 400 });
          }
          if (direction && !["in", "out", "neutral"].includes(direction)) {
            return Response.json({ ok: false, error: "Filtro de movimento inválido." }, { status: 400 });
          }
          const validDate = (value: string | null) => value === null || (Number.isFinite(Date.parse(value)) && value.length <= 40);
          if (!validDate(fromDate) || !validDate(toDate) ||
              (fromDate && toDate && fromDate > toDate)) {
            return Response.json({ ok: false, error: "Período de datas inválido." }, { status: 400 });
          }

          transaction = await beginAuthenticatedTransaction(request);
          const { client, identity } = transaction;
          const result = await client.query<StockMovementRow>(
            `SELECT
              id AS id,
              operation_id AS "operationId",
              to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS date,
              operation_type AS type,
              product_id AS "productId",
              product_code AS "productCode",
              product_name AS "productName",
              unit,
              quantity::text AS quantity,
              total_value::text AS "totalValue",
              stock_before::text AS "stockBefore",
              stock_after::text AS "stockAfter",
              delta::text AS delta,
              operator_snapshot AS operator,
              details
            FROM public.stock_movements
            WHERE tenant_id = $1
              AND ($2::text IS NULL OR operation_type = $2)
              AND ($3::text IS NULL OR
                ($3 = 'in' AND delta > 0) OR
                ($3 = 'out' AND delta < 0) OR
                ($3 = 'neutral' AND delta = 0))
              AND ($4::text = '' OR
                product_name ILIKE '%' || $4 || '%' OR
                COALESCE(product_code, '') ILIKE '%' || $4 || '%' OR
                COALESCE(operator_snapshot, '') ILIKE '%' || $4 || '%' OR
                COALESCE(details, '') ILIKE '%' || $4 || '%')
              AND ($5::timestamptz IS NULL OR occurred_at >= $5::timestamptz)
              AND ($6::timestamptz IS NULL OR occurred_at < $6::timestamptz)
              AND ($7::timestamptz IS NULL OR (occurred_at, id) < ($7::timestamptz, $8::text))
            ORDER BY occurred_at DESC, id DESC
            LIMIT $9`,
            [
              identity.accountId, operation, direction, search, fromDate, toDate,
              cursor?.date ?? null, cursor?.id ?? null, Number(rawLimit) + 1,
            ],
          );
          const hasMore = result.rows.length > Number(rawLimit);
          const rows = result.rows.slice(0, Number(rawLimit));
          const last = rows[rows.length - 1];
          const nextCursor = hasMore && last
            ? Buffer.from(JSON.stringify({ date: last.date, id: last.id }), "utf8").toString("base64url")
            : null;
          await releaseTransaction(client, true);
          transaction = null;
          return Response.json({ ok: true, movements: rows, nextCursor, hasMore }, {
            headers: { "Cache-Control": "no-store" },
          });
        } catch (error) {
          if (transaction) {
            try { await releaseTransaction(transaction.client, false); } catch {}
          }
          return jsonError(error);
        }
      },
    },
  },
});
