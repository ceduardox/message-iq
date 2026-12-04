import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "wouter";
import { ArrowLeft, BarChart3, ChevronLeft, ChevronRight, Download, FileSpreadsheet, FileText, Loader2, RefreshCw, Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

interface ProspectRow {
  id: number;
  waId: string;
  contactName: string | null;
  assignedAgentId: number | null;
  agentName: string | null;
  orderStatus: string | null;
  kanbanColumn: string | null;
  adId: string | null;
  lastMessage: string | null;
  needsHumanAttention: boolean | null;
  shouldCall: boolean | null;
  labelName: string | null;
  labelColor: string | null;
  lastComment: string | null;
  lastCommentAuthor: string | null;
  lastCommentAt: string | null;
  entryAt: string | null;
  lastMessageAt: string | null;
}

interface AgentOption {
  id: number;
  name: string;
}

const STATUS_OPTIONS = [
  { value: "", label: "Todos los estados" },
  { value: "nuevo", label: "Nuevos" },
  { value: "pending", label: "Por cerrar" },
  { value: "ready", label: "Listos" },
  { value: "delivered", label: "Cerrados" },
  { value: "humano", label: "Requiere humano" },
  { value: "llamar", label: "Por llamar" },
  { value: "sin_agente", label: "Sin agente" },
];

function toLocalDateKey(value: Date): string {
  const y = value.getFullYear();
  const m = String(value.getMonth() + 1).padStart(2, "0");
  const d = String(value.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function shiftDate(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return toLocalDateKey(d);
}

function formatDateTime(value: string | null): string {
  if (!value) return "—";
  const [datePart, timePart] = value.split("T");
  const [y, m, d] = datePart.split("-");
  if (!y || !m || !d) return value;
  return `${d}/${m}/${y.slice(2)}${timePart ? ` ${timePart.slice(0, 5)}` : ""}`;
}

function statusLabel(row: ProspectRow): { label: string; className: string } {
  if (row.needsHumanAttention) return { label: "Humano", className: "border-red-500/40 bg-red-500/10 text-red-300" };
  if (row.shouldCall) return { label: "Llamar", className: "border-emerald-500/40 bg-emerald-500/10 text-emerald-300" };
  if (row.orderStatus === "pending") return { label: "Por cerrar", className: "border-cyan-500/40 bg-cyan-500/10 text-cyan-300" };
  if (row.orderStatus === "ready") return { label: "Listo", className: "border-sky-500/40 bg-sky-500/10 text-sky-300" };
  if (row.orderStatus === "delivered") return { label: "Cerrado", className: "border-slate-500/40 bg-slate-500/10 text-slate-300" };
  return { label: "Nuevo", className: "border-violet-500/40 bg-violet-500/10 text-violet-300" };
}

function csvEscape(value: unknown): string {
  const text = value == null ? "" : String(value);
  return `"${text.replace(/"/g, '""')}"`;
}

function getPageItems(current: number, totalPages: number): Array<number | "…"> {
  if (totalPages <= 7) return Array.from({ length: totalPages }, (_, i) => i);
  const items: Array<number | "…"> = [0];
  const start = Math.max(1, current - 1);
  const end = Math.min(totalPages - 2, current + 1);
  if (start > 1) items.push("…");
  for (let i = start; i <= end; i++) items.push(i);
  if (end < totalPages - 2) items.push("…");
  items.push(totalPages - 1);
  return items;
}

const printCss = `
@media print {
  @page { size: landscape; margin: 10mm; }
  body { background: #fff !important; }
  .print-hide { display: none !important; }
  .print-area { color: #111 !important; }
  .print-area table { width: 100% !important; min-width: 0 !important; table-layout: fixed !important; border-collapse: collapse; }
  .print-area .overflow-x-auto { overflow: visible !important; }
  .print-area th, .print-area td { border: 1px solid #cbd5e1; padding: 4px 6px; font-size: 10px; color: #111 !important; word-break: break-word !important; overflow-wrap: anywhere !important; }
  .print-area td, .print-area td * { max-width: none !important; white-space: normal !important; overflow: visible !important; text-overflow: clip !important; }
  .print-area td span { white-space: nowrap !important; }
  .print-area tr { break-inside: avoid !important; page-break-inside: avoid !important; }
  .print-area thead { display: table-header-group !important; }
  .print-area thead th { background: #e2e8f0 !important; }
}
`;

const PAGE_SIZE = 100;
const EXPORT_MAX = 20000;

export default function ReportsPage() {
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [agentId, setAgentId] = useState("");
  const [status, setStatus] = useState("");
  const [q, setQ] = useState("");
  const [page, setPage] = useState(0);
  const [printRows, setPrintRows] = useState<ProspectRow[] | null>(null);
  const [exporting, setExporting] = useState(false);

  useEffect(() => {
    setPage(0);
  }, [from, to, agentId, status, q]);

  const { data: agents = [] } = useQuery<AgentOption[]>({
    queryKey: ["/api/agents"],
    queryFn: async () => {
      const res = await fetch("/api/agents", { credentials: "include" });
      if (!res.ok) return [];
      return res.json();
    },
    retry: false,
  });

  const filterParams = useMemo(() => {
    const search = new URLSearchParams();
    if (from) search.set("from", from);
    if (to) search.set("to", to);
    if (agentId) search.set("agentId", agentId);
    if (status) search.set("status", status);
    if (q.trim()) search.set("q", q.trim());
    return search.toString();
  }, [from, to, agentId, status, q]);

  const params = useMemo(() => {
    const search = new URLSearchParams(filterParams);
    search.set("limit", String(PAGE_SIZE));
    search.set("offset", String(page * PAGE_SIZE));
    return search.toString();
  }, [filterParams, page]);

  const { data, isLoading, isFetching, refetch } = useQuery<{ rows: ProspectRow[]; total: number }>({
    queryKey: ["/api/reports/prospects", params],
    queryFn: async () => {
      const res = await fetch(`/api/reports/prospects?${params}`, { credentials: "include" });
      if (!res.ok) throw new Error("No se pudo cargar el reporte");
      return res.json();
    },
  });
  const rows = data?.rows ?? [];
  const total = data?.total ?? 0;
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const tableRows = printRows ?? rows;
  const pageItems = useMemo(() => getPageItems(page, totalPages), [page, totalPages]);

  useEffect(() => {
    if (data && page > totalPages - 1) setPage(Math.max(0, totalPages - 1));
  }, [data, page, totalPages]);

  const fetchAllRows = async (): Promise<ProspectRow[]> => {
    const all: ProspectRow[] = [];
    let offset = 0;
    while (offset < EXPORT_MAX) {
      const search = new URLSearchParams(filterParams);
      search.set("limit", "2000");
      search.set("offset", String(offset));
      const res = await fetch(`/api/reports/prospects?${search.toString()}`, { credentials: "include" });
      if (!res.ok) break;
      const json = (await res.json()) as { rows: ProspectRow[]; total: number };
      all.push(...json.rows);
      offset += json.rows.length;
      if (json.rows.length === 0 || offset >= json.total) break;
    }
    return all;
  };

  const exportCsv = async () => {
    if (total > EXPORT_MAX && !window.confirm(`Se exportarán los primeros ${EXPORT_MAX.toLocaleString("es-BO")} de ${total} prospectos. ¿Continuar?`)) {
      return;
    }
    setExporting(true);
    try {
      const all = await fetchAllRows();
      const headers = ["Fecha ingreso", "Número", "Nombre", "Agente", "Estado", "Etiqueta", "Ad ID", "Último comentario", "Comentario por", "Comentario fecha", "Último mensaje", "Último mensaje (fecha)"];
      const lines = [headers.map(csvEscape).join(",")];
      for (const row of all) {
        const st = statusLabel(row).label;
        lines.push(
          [
            formatDateTime(row.entryAt),
            row.waId,
            row.contactName || "",
            row.agentName || "Sin agente",
            st,
            row.labelName || "",
            row.adId || "",
            (row.lastComment || "").replace(/\s+/g, " ").trim(),
            row.lastCommentAuthor || "",
            row.lastCommentAt ? formatDateTime(row.lastCommentAt) : "",
            (row.lastMessage || "").replace(/\s+/g, " ").trim(),
            formatDateTime(row.lastMessageAt),
          ]
            .map(csvEscape)
            .join(","),
        );
      }
      const blob = new Blob(["\uFEFF" + lines.join("\r\n")], { type: "text/csv;charset=utf-8;" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `prospectos-${from || "inicio"}_${to || "hoy"}.csv`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
    } finally {
      setExporting(false);
    }
  };

  const exportPdf = async () => {
    setExporting(true);
    try {
      const all = await fetchAllRows();
      setPrintRows(all);
      await new Promise((resolve) => setTimeout(resolve, 300));
      window.print();
      setPrintRows(null);
    } finally {
      setExporting(false);
    }
  };

  const resetFilters = () => {
    setFrom("");
    setTo("");
    setAgentId("");
    setStatus("");
    setQ("");
  };

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 print:bg-white print:text-black">
      <style dangerouslySetInnerHTML={{ __html: printCss }} />

      <header className="sticky top-0 z-20 border-b border-slate-800/80 bg-slate-950/90 backdrop-blur-xl print:hidden">
        <div className="mx-auto flex max-w-7xl items-center gap-3 px-4 py-3">
          <Link href="/">
            <Button variant="ghost" size="icon" className="text-slate-400 hover:text-white" data-testid="button-back-reports">
              <ArrowLeft className="h-5 w-5" />
            </Button>
          </Link>
          <div className="hidden h-10 w-10 items-center justify-center rounded-xl bg-gradient-to-br from-emerald-500 to-cyan-600 shadow-lg shadow-emerald-500/20 sm:flex">
            <BarChart3 className="h-5 w-5 text-white" />
          </div>
          <div className="min-w-0 flex-1">
            <h1 className="truncate text-lg font-bold">Reporte de prospectos</h1>
            <p className="truncate text-xs text-slate-500">{total} registro(s) · página {page + 1} de {totalPages}</p>
          </div>
          <Button onClick={exportCsv} disabled={total === 0 || exporting} className="bg-gradient-to-r from-emerald-600 to-cyan-600 border-0 transition-transform active:scale-[0.98]" data-testid="button-export-csv">
            {exporting ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <FileSpreadsheet className="mr-2 h-4 w-4" />}
            <span className="hidden sm:inline">Excel</span>
          </Button>
          <Button onClick={exportPdf} disabled={total === 0 || exporting} variant="outline" className="border-slate-600 bg-slate-900/60 text-slate-200 transition-transform active:scale-[0.98]" data-testid="button-export-pdf">
            {exporting ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <FileText className="mr-2 h-4 w-4" />}
            <span className="hidden sm:inline">PDF</span>
          </Button>
        </div>
      </header>

      <main className="print-area mx-auto max-w-7xl space-y-4 px-4 pb-10 pt-4">
        <section className="rounded-2xl border border-slate-700/60 bg-slate-900/60 p-4 print-hide">
          <div className="grid grid-cols-2 gap-2 lg:grid-cols-6">
            <div className="min-w-0">
              <label className="mb-1 block text-[11px] text-slate-400">Desde</label>
              <Input type="date" value={from} onChange={(e) => setFrom(e.target.value)} className="h-9 border-slate-700/60 bg-slate-950/70 text-white" data-testid="input-report-from" />
            </div>
            <div className="min-w-0">
              <label className="mb-1 block text-[11px] text-slate-400">Hasta</label>
              <Input type="date" value={to} onChange={(e) => setTo(e.target.value)} className="h-9 border-slate-700/60 bg-slate-950/70 text-white" data-testid="input-report-to" />
            </div>
            <div className="min-w-0">
              <label className="mb-1 block text-[11px] text-slate-400">Agente</label>
              <select
                value={agentId}
                onChange={(e) => setAgentId(e.target.value)}
                className="h-9 w-full rounded-md border border-slate-700/60 bg-slate-950/70 px-2 text-sm text-white"
                data-testid="select-report-agent"
              >
                <option value="">Todos</option>
                {agents.map((agent) => (
                  <option key={agent.id} value={agent.id}>{agent.name}</option>
                ))}
              </select>
            </div>
            <div className="min-w-0">
              <label className="mb-1 block text-[11px] text-slate-400">Estado</label>
              <select
                value={status}
                onChange={(e) => setStatus(e.target.value)}
                className="h-9 w-full rounded-md border border-slate-700/60 bg-slate-950/70 px-2 text-sm text-white"
                data-testid="select-report-status"
              >
                {STATUS_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>{option.label}</option>
                ))}
              </select>
            </div>
            <div className="col-span-2 min-w-0">
              <label className="mb-1 block text-[11px] text-slate-400">Buscar número o nombre</label>
              <div className="relative">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-500" />
                <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Ej. 5916... o María" className="h-9 border-slate-700/60 bg-slate-950/70 pl-8 text-white" data-testid="input-report-search" />
              </div>
            </div>
          </div>

          <div className="mt-3 flex flex-wrap items-center gap-1.5">
            <Button type="button" variant="outline" size="sm" className="h-8 border-slate-700 bg-slate-900/60 text-slate-200" onClick={() => { setFrom(shiftDate(0)); setTo(shiftDate(0)); }}>Hoy</Button>
            <Button type="button" variant="outline" size="sm" className="h-8 border-slate-700 bg-slate-900/60 text-slate-200" onClick={() => { setFrom(shiftDate(-6)); setTo(shiftDate(0)); }}>7 días</Button>
            <Button type="button" variant="outline" size="sm" className="h-8 border-slate-700 bg-slate-900/60 text-slate-200" onClick={() => { setFrom(shiftDate(-29)); setTo(shiftDate(0)); }}>30 días</Button>
            <Button type="button" variant="outline" size="sm" className="h-8 border-slate-700 bg-slate-900/60 text-slate-200" onClick={() => { setFrom(""); setTo(""); }}>Todo</Button>
            <Button type="button" variant="ghost" size="sm" className="h-8 text-slate-400" onClick={resetFilters}>Limpiar</Button>
            <Button type="button" variant="ghost" size="sm" className="ml-auto h-8 text-slate-400" onClick={() => refetch()} disabled={isFetching}>
              {isFetching ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="mr-1.5 h-3.5 w-3.5" />}
              Actualizar
            </Button>
          </div>
        </section>

        <section className="overflow-hidden rounded-2xl border border-slate-700/60 bg-slate-900/60 print:border-0 print:bg-white">
          <div className="hidden items-center justify-between border-b border-slate-700/60 px-4 py-2 text-xs text-slate-500 print:flex print:text-black">
            <span>Reporte de prospectos</span>
            <span>{from || to ? `${from || "inicio"} a ${to || "hoy"}` : "Histórico completo"}</span>
          </div>

          {isLoading ? (
            <div className="flex justify-center py-16"><Loader2 className="h-6 w-6 animate-spin text-slate-400" /></div>
          ) : rows.length === 0 ? (
            <div className="py-16 text-center text-sm text-slate-500">No hay prospectos con esos filtros.</div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[1100px] text-sm" data-testid="table-report-prospects">
                <colgroup>
                  <col style={{ width: "9%" }} />
                  <col style={{ width: "12%" }} />
                  <col style={{ width: "14%" }} />
                  <col style={{ width: "10%" }} />
                  <col style={{ width: "10%" }} />
                  <col style={{ width: "8%" }} />
                  <col style={{ width: "16%" }} />
                  <col style={{ width: "21%" }} />
                </colgroup>
                <thead className="bg-slate-900/95 text-[11px] uppercase tracking-wide text-slate-400 print:bg-slate-200">
                  <tr>
                    <th className="px-3 py-2 text-left font-medium">Ingreso</th>
                    <th className="px-3 py-2 text-left font-medium">Número</th>
                    <th className="px-3 py-2 text-left font-medium">Nombre</th>
                    <th className="px-3 py-2 text-left font-medium">Agente</th>
                    <th className="px-3 py-2 text-left font-medium">Estado</th>
                    <th className="px-3 py-2 text-left font-medium">Etiqueta</th>
                    <th className="px-3 py-2 text-left font-medium">Último comentario</th>
                    <th className="px-3 py-2 text-left font-medium">Último mensaje</th>
                  </tr>
                </thead>
                <tbody>
                  {tableRows.map((row) => {
                    const st = statusLabel(row);
                    return (
                      <tr key={row.id} className="border-t border-slate-800/70 hover:bg-slate-800/30 print:border-slate-300">
                        <td className="whitespace-nowrap px-3 py-2 tabular-nums text-slate-300">{formatDateTime(row.entryAt)}</td>
                        <td className="whitespace-nowrap px-3 py-2 font-medium text-slate-100">{row.waId}</td>
                        <td className="max-w-[180px] whitespace-normal break-words px-3 py-2 text-slate-200" title={row.contactName || undefined}>{row.contactName || "—"}</td>
                        <td className="whitespace-nowrap px-3 py-2 text-slate-300">{row.agentName || "Sin agente"}</td>
                        <td className="whitespace-nowrap px-3 py-2">
                          <span className={cn("inline-flex rounded-full border px-2 py-0.5 text-[11px] font-medium", st.className)}>{st.label}</span>
                        </td>
                        <td className="whitespace-nowrap px-3 py-2">
                          {row.labelName ? (
                            <span className="inline-flex items-center gap-1.5 text-xs text-slate-300">
                              <span className="h-2 w-2 rounded-full" style={{ background: row.labelColor || "#64748b" }} />
                              {row.labelName}
                            </span>
                          ) : (
                            <span className="text-slate-500">—</span>
                          )}
                        </td>
                        <td className="max-w-[260px] px-3 py-2">
                          {row.lastComment ? (
                            <div className="min-w-0">
                              <p className="whitespace-normal break-words text-xs text-slate-300" title={row.lastComment}>{row.lastComment}</p>
                              <p className="whitespace-normal break-words text-[10px] text-slate-500">
                                {row.lastCommentAuthor || "—"}
                                {row.lastCommentAt ? ` · ${formatDateTime(row.lastCommentAt)}` : ""}
                              </p>
                            </div>
                          ) : (
                            <span className="text-slate-500">—</span>
                          )}
                        </td>
                        <td className="max-w-[320px] whitespace-normal break-words px-3 py-2 text-xs text-slate-400" title={row.lastMessage || undefined}>{row.lastMessage || "—"}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>

        <div className="flex flex-wrap items-center justify-between gap-2 print:hidden">
          <span className="text-[11px] text-slate-500">
            {total === 0 ? "0" : `${page * PAGE_SIZE + 1}–${page * PAGE_SIZE + rows.length}`} de {total} prospecto(s)
          </span>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-8 border-slate-700 bg-slate-900/60 text-slate-200"
              disabled={page === 0}
              onClick={() => setPage((p) => Math.max(0, p - 1))}
              data-testid="button-report-prev"
            >
              <ChevronLeft className="mr-1 h-3.5 w-3.5" /> Anterior
            </Button>
            <span className="text-xs text-slate-400 sm:hidden">Página {page + 1} de {totalPages}</span>
            <div className="hidden items-center gap-1 sm:flex">
              {pageItems.map((item, index) =>
                item === "…" ? (
                  <span key={`ellipsis-${index}`} className="px-1 text-xs text-slate-500">…</span>
                ) : (
                  <Button
                    key={item}
                    type="button"
                    size="sm"
                    variant={item === page ? "default" : "outline"}
                    className={cn(
                      "h-8 min-w-8 px-2 text-xs",
                      item === page
                        ? "border-0 bg-gradient-to-r from-emerald-600 to-cyan-600 text-white"
                        : "border-slate-700 bg-slate-900/60 text-slate-200",
                    )}
                    onClick={() => setPage(item)}
                    data-testid={`button-report-page-${item + 1}`}
                  >
                    {item + 1}
                  </Button>
                ),
              )}
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-8 border-slate-700 bg-slate-900/60 text-slate-200"
              disabled={page >= totalPages - 1}
              onClick={() => setPage((p) => p + 1)}
              data-testid="button-report-next"
            >
              Siguiente <ChevronRight className="ml-1 h-3.5 w-3.5" />
            </Button>
          </div>
        </div>

        <div className="flex items-center justify-between gap-3 text-[11px] text-slate-500 print:flex print:text-black">
          <span>{total} prospecto(s) · ingreso = primer mensaje</span>
          <span className="flex items-center gap-1 print:hidden"><Download className="h-3 w-3" /> Excel (CSV) exporta todo el filtro</span>
        </div>
      </main>
    </div>
  );
}
