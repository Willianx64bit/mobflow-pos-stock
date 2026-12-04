import type { ReactNode } from "react";

type DraftPaginationProps = {
  total: number;
  page: number;
  pageSize?: number;
  onPageChange: (page: number) => void;
};

export function DraftPagination({ total, page, pageSize = 50, onPageChange }: DraftPaginationProps) {
  if (total <= pageSize) return null;
  const pages = Math.ceil(total / pageSize);
  const start = page * pageSize + 1;
  const end = Math.min(total, (page + 1) * pageSize);
  return (
    <div className="my-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-secondary/30 px-3 py-3">
      <span className="text-xs md:text-sm text-muted-foreground">Mostrando <strong className="text-foreground">{start}–{end}</strong> de <strong className="text-foreground">{total}</strong> produtos</span>
      <div className="flex items-center gap-2">
        <button type="button" onClick={() => onPageChange(Math.max(0, page - 1))} disabled={page <= 0} className="rounded-lg border border-border bg-background px-3 py-2 text-sm font-semibold disabled:cursor-not-allowed disabled:opacity-40">Anterior</button>
        <span className="min-w-[88px] text-center text-xs md:text-sm text-muted-foreground">Página {page + 1} de {pages}</span>
        <button type="button" onClick={() => onPageChange(Math.min(pages - 1, page + 1))} disabled={page >= pages - 1} className="rounded-lg border border-border bg-background px-3 py-2 text-sm font-semibold disabled:cursor-not-allowed disabled:opacity-40">Próxima</button>
      </div>
    </div>
  );
}
