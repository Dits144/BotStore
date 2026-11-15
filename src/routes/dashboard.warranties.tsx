import { createFileRoute } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { ChevronDown, ChevronLeft, ChevronRight, RefreshCw, Search } from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select";
import { fetchWarranties, type WarrantyRecord } from "../lib/api";
import { useAuth } from "../lib/auth-context";

export const Route = createFileRoute("/dashboard/warranties")({
  component: WarrantiesPage,
});

type Filter = "all" | "processing" | "active" | "expired" | "unknown" | "inactive";
const PAGE_SIZE = 15;
const filters: Filter[] = ["all", "active", "processing", "expired", "unknown", "inactive"];
const badgeStyles: Record<Filter, string> = {
  all: "",
  active: "border-emerald-400/20 bg-emerald-400/10 text-emerald-400",
  processing: "border-amber-400/20 bg-amber-400/10 text-amber-400",
  expired: "border-red-400/20 bg-red-400/10 text-red-400",
  unknown: "border-amber-400/20 bg-amber-400/10 text-amber-400",
  inactive: "border-red-400/20 bg-red-400/10 text-red-400",
};

function remainingLabel(expiresAt: string | null, now: number): string {
  const expiry = validTime(expiresAt);
  if (expiry === null) return "Durasi belum diketahui";
  const remaining = expiry - now;
  if (remaining <= 0) return "Sudah berakhir";
  const days = Math.floor(remaining / 86_400_000);
  const hours = Math.floor((remaining % 86_400_000) / 3_600_000);
  const minutes = Math.floor((remaining % 3_600_000) / 60_000);
  return days > 0 ? `${days} hari ${hours} jam` : `${hours} jam ${minutes} menit`;
}

function validTime(value: string | null): number | null {
  if (!value) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : null;
}

function formatDate(value: string | null): string {
  const time = validTime(value);
  return time === null
    ? "—"
    : new Intl.DateTimeFormat("id-ID", {
        dateStyle: "medium",
        timeStyle: "short",
      }).format(time);
}

function category(item: WarrantyRecord, now: number): Filter {
  // A countdown starts when the order is processed, but warranty eligibility
  // requires an explicit completed transaction. Never infer it from the clock.
  if (item.status !== "done") {
    return item.status === "pending" || item.status === "processing" ? "processing" : "inactive";
  }
  const expiry = validTime(item.expires_at);
  if (expiry === null) return "unknown";
  return expiry <= now ? "expired" : "active";
}

const labels: Record<Filter, string> = {
  all: "Semua",
  processing: "Belum selesai",
  active: "Garansi berlaku",
  expired: "Masa aktif habis",
  unknown: "Durasi belum diketahui",
  inactive: "Tidak berlaku",
};

function WarrantiesPage() {
  const { activeGroup } = useAuth();
  const token = activeGroup?.token ?? "";
  const [filter, setFilter] = useState<Filter>("all");
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  useEffect(() => {
    setPage(1);
  }, [token]); // Switch groups without retaining an old page.

  const {
    data: items = [],
    isLoading,
    isError,
    error,
    refetch,
    isFetching,
  } = useQuery({
    queryKey: ["warranties", token],
    queryFn: () => fetchWarranties(token),
    enabled: !!token,
    refetchInterval: 30_000,
  });

  const visible = useMemo(() => {
    const term = search.trim().toLocaleLowerCase("id-ID");
    return items.filter((item) => {
      if (filter !== "all" && category(item, now) !== filter) return false;
      return (
        !term ||
        [item.trx_id, item.group_name, item.customer_name, item.product].some((value) =>
          value?.toLocaleLowerCase("id-ID").includes(term),
        )
      );
    });
  }, [items, filter, search, now]);

  const counts = useMemo(() => {
    const result: Record<Filter, number> = {
      all: items.length,
      active: 0,
      processing: 0,
      expired: 0,
      unknown: 0,
      inactive: 0,
    };
    items.forEach((item) => {
      result[category(item, now)] += 1;
    });
    return result;
  }, [items, now]);
  const totalPages = Math.max(1, Math.ceil(visible.length / PAGE_SIZE));
  const currentPage = Math.min(page, totalPages);
  const pageItems = visible.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE);

  return (
    <div className="mx-auto max-w-6xl space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3 animate-fade-in-up">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Masa Aktif &amp; Garansi</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Hitung mundur sejak pesanan diproses. Garansi hanya berlaku setelah transaksi ditandai
            selesai.
          </p>
        </div>
        <Button
          variant="outline"
          size="sm"
          onClick={() => refetch()}
          disabled={!token || isFetching}
        >
          <RefreshCw className={`mr-2 h-4 w-4 ${isFetching ? "animate-spin" : ""}`} /> Perbarui
        </Button>
      </div>

      {!token ? (
        <div className="glass rounded-2xl p-10 text-center text-sm text-muted-foreground">
          Pilih grup aktif terlebih dahulu.
        </div>
      ) : (
        <div className="glass rounded-2xl p-4 sm:p-6 animate-fade-in-up">
          <div className="mb-3 flex flex-wrap gap-2">
            {filters.slice(0, 5).map((key) => (
              <Button
                key={key}
                type="button"
                size="sm"
                variant={filter === key ? "default" : "outline"}
                aria-pressed={filter === key}
                onClick={() => {
                  setFilter(key);
                  setPage(1);
                }}
                className="h-8 px-2.5 text-xs"
              >
                {labels[key]} <span className="ml-1 opacity-70">{counts[key]}</span>
              </Button>
            ))}
          </div>
          <div className="mb-3 flex flex-wrap items-center gap-2">
            <div className="relative min-w-[200px] flex-1">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                aria-label="Cari transaksi, pelanggan, produk, atau grup"
                placeholder="Cari TRX, pelanggan, produk..."
                value={search}
                onChange={(event) => {
                  setSearch(event.target.value);
                  setPage(1);
                }}
                className="h-9 border-white/10 bg-white/5 pl-9"
              />
            </div>
            <Select
              value={filter}
              onValueChange={(value) => {
                setFilter(value as Filter);
                setPage(1);
              }}
            >
              <SelectTrigger
                aria-label="Filter masa aktif dan garansi"
                className="w-[205px] border-white/10 bg-white/5"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent className="border-white/10 bg-popover/95 backdrop-blur-xl">
                {filters.map((key) => (
                  <SelectItem key={key} value={key}>
                    {labels[key]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          {isLoading ? (
            <p className="py-16 text-center text-sm text-muted-foreground">
              Memuat masa aktif dan garansi...
            </p>
          ) : isError ? (
            <div role="alert" className="py-12 text-center text-sm text-destructive">
              {error instanceof Error ? error.message : "Gagal memuat data garansi."}
            </div>
          ) : visible.length === 0 ? (
            <p className="py-16 text-center text-sm text-muted-foreground">
              {items.length === 0
                ? "Belum ada pesanan dengan masa aktif."
                : "Tidak ada pesanan yang cocok dengan pencarian atau filter."}
            </p>
          ) : (
            <>
              <p className="mb-2 text-xs text-muted-foreground">
                {visible.length} transaksi · {currentPage} dari {totalPages} halaman
              </p>
              <div className="divide-y divide-white/10 rounded-lg border border-white/10">
                {pageItems.map((item) => {
                  const state = category(item, now);
                  return (
                    <details
                      key={item.trx_id}
                      className="group bg-white/[0.02] open:bg-white/[0.04]"
                    >
                      <summary className="flex cursor-pointer list-none flex-wrap items-center gap-x-3 gap-y-1.5 px-3 py-2.5 hover:bg-white/[0.05] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-primary [&::-webkit-details-marker]:hidden sm:flex-nowrap">
                        <span className="min-w-0 flex-1 basis-full sm:basis-0">
                          <span className="block truncate text-sm font-medium capitalize">
                            {item.product || "Produk tidak diketahui"}
                          </span>
                          <span className="block truncate text-xs text-muted-foreground">
                            {item.customer_name || "Pelanggan tidak diketahui"} · {item.trx_id}
                          </span>
                        </span>
                        <span
                          className={`shrink-0 rounded-full border px-2 py-0.5 text-[11px] font-medium ${badgeStyles[state]}`}
                        >
                          {labels[state]}
                        </span>
                        <span className="shrink-0 text-xs tabular-nums text-muted-foreground sm:w-28 sm:text-right">
                          {state === "inactive"
                            ? "Tidak berlaku"
                            : remainingLabel(item.expires_at, now)}
                        </span>
                        <ChevronDown
                          className="ml-auto h-4 w-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-180 sm:ml-0"
                          aria-hidden="true"
                        />
                      </summary>
                      <div className="grid gap-x-4 gap-y-2 border-t border-white/10 px-3 py-3 text-xs sm:grid-cols-2">
                        <div>
                          <span className="text-muted-foreground">Grup: </span>
                          {item.group_name || activeGroup?.name || "Tidak diketahui"}
                        </div>
                        <div>
                          <span className="text-muted-foreground">Durasi: </span>
                          {item.duration_label || "Belum diketahui"}
                        </div>
                        <div>
                          <span className="text-muted-foreground">Mulai: </span>
                          {formatDate(item.started_at)}
                        </div>
                        <div>
                          <span className="text-muted-foreground">Berakhir: </span>
                          {formatDate(item.expires_at)}
                        </div>
                        {(state === "processing" || state === "unknown" || state === "active") && (
                          <p className="sm:col-span-2 text-muted-foreground">
                            {state === "processing"
                              ? "Transaksi belum selesai; garansi belum berlaku."
                              : state === "unknown"
                                ? "Transaksi selesai, tetapi durasi atau tanggal berakhir belum diketahui; garansi belum dapat ditentukan."
                                : "Transaksi selesai · garansi berlaku."}
                          </p>
                        )}
                      </div>
                    </details>
                  );
                })}
              </div>
              {totalPages > 1 && (
                <nav
                  aria-label="Halaman transaksi"
                  className="mt-3 flex items-center justify-end gap-2"
                >
                  <Button
                    variant="outline"
                    size="sm"
                    aria-label="Halaman sebelumnya"
                    disabled={currentPage <= 1}
                    onClick={() => setPage(currentPage - 1)}
                  >
                    <ChevronLeft className="h-4 w-4" />
                  </Button>
                  <span className="text-xs tabular-nums text-muted-foreground">
                    {currentPage} / {totalPages}
                  </span>
                  <Button
                    variant="outline"
                    size="sm"
                    aria-label="Halaman berikutnya"
                    disabled={currentPage >= totalPages}
                    onClick={() => setPage(currentPage + 1)}
                  >
                    <ChevronRight className="h-4 w-4" />
                  </Button>
                </nav>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
