"use client";

import React, { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  Activity,
  CheckCircle2,
  FileCheck2,
  Flame,
  Pause,
  Play,
  Plus,
  Radio,
  RefreshCw,
  RotateCcw,
  Shield,
  ShieldAlert,
  Sliders,
  Terminal,
  Trash2,
} from "lucide-react";
import { exchangeApi } from "@/lib/api";
import { formatCountdown, formatINR, formatPrice, formatQty, toNum } from "@/lib/format";
import { useAuthStore } from "@/store/authStore";
import type {
  AuditEntry,
  GameSummary,
  MarketDataAssignment,
  MarketDataSetSummary,
  SurveillanceDashboard,
} from "@/types/exchange";

type AdminTab = "LIFECYCLE" | "SURVEILLANCE" | "AUDIT";
export default function AdminControlRoomPage() {
  const router = useRouter();
  const { user, hydrated, hydrate, logout } = useAuthStore();

  const [tab, setTab] = useState<AdminTab>("SURVEILLANCE");
  const [games, setGames] = useState<GameSummary[]>([]);
  const [selectedGameId, setSelectedGameId] = useState<string>("");
  const [surveillance, setSurveillance] = useState<SurveillanceDashboard | null>(null);
  const [auditLogs, setAuditLogs] = useState<AuditEntry[]>([]);
  const [bannerMsg, setBannerMsg] = useState<{ tone: "ok" | "err"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  // Create Game State
  const [newGameCode, setNewGameCode] = useState("MTT-HEAT2");
  const [newGameName, setNewGameName] = useState("Mumbai Trading Tournament — Heat 2");
  const [newTradingSec, setNewTradingSec] = useState("2700");
  const [newSettleSec, setNewSettleSec] = useState("300");
  const [newPoolShares, setNewPoolShares] = useState("15000");
  const [newShortLimit, setNewShortLimit] = useState("500");
  const [newInitMargin, setNewInitMargin] = useState("0.50");
  const [newMaintMargin, setNewMaintMargin] = useState("0.25");
  const [newInitialCash, setNewInitialCash] = useState("500000");
  const [marketDatasets, setMarketDatasets] = useState<MarketDataSetSummary[]>([]);
  const [datasetDirectory, setDatasetDirectory] = useState("");
  const [datasetFilesOnDisk, setDatasetFilesOnDisk] = useState<string[]>([]);
  const [datasetAssignment, setDatasetAssignment] = useState<MarketDataAssignment | null>(null);
  const [datasetSymbol, setDatasetSymbol] = useState("RELIANCE");
  const [datasetId, setDatasetId] = useState("");
  const [historicalRecordCount, setHistoricalRecordCount] = useState("80");
  const [newScenarioId, setNewScenarioId] = useState("");
  const [newScenarioSeed, setNewScenarioSeed] = useState("81357");

  // Emergency / Lifecycle Reason
  const [actionReason, setActionReason] = useState("Tournament Director operational command");

  useEffect(() => {
    hydrate();
  }, [hydrate]);

  const notify = (tone: "ok" | "err", text: string) => {
    setBannerMsg({ tone, text });
    setTimeout(() => setBannerMsg(null), 6000);
  };

  const loadGamesList = useCallback(async () => {
    const gRes = await exchangeApi.listGames();
    setGames(gRes.games);
    if (!selectedGameId && gRes.games.length > 0) {
      const live = gRes.games.find((g) => g.code === "MTT-ROUND1") || gRes.games[0];
      setSelectedGameId(live.game_id);
    }
  }, [selectedGameId]);

  /** The live block: prices, books and participant state. */
  const refreshSurveillance = useCallback(async (gid: string) => {
    if (!gid) return;
    try {
      setSurveillance(await exchangeApi.adminSurveillance(gid));
    } catch (err) {
      notify("err", err instanceof Error ? err.message : "Failed to load surveillance data");
    }
  }, []);

  /** The slow-moving block: audit trail and dataset mapping. */
  const refreshAdminReference = useCallback(async (gid: string) => {
    if (!gid) return;
    try {
      const [aRes, assignment] = await Promise.all([
        exchangeApi.adminAuditLogs(gid, 120),
        exchangeApi.adminGameMarketData(gid).catch(() => null),
      ]);
      setAuditLogs(aRes.audit_logs);
      setDatasetAssignment(assignment);
    } catch (err) {
      notify("err", err instanceof Error ? err.message : "Failed to load surveillance data");
    }
  }, []);

  const refreshAdminWorkspace = useCallback(
    async (gid: string) => {
      await Promise.all([refreshSurveillance(gid), refreshAdminReference(gid)]);
    },
    [refreshSurveillance, refreshAdminReference]
  );

  useEffect(() => {
    if (!hydrated) return;
    if (!user) {
      router.replace("/");
      return;
    }
    if (user.role !== "ADMIN") {
      router.replace("/terminal");
      return;
    }
    loadGamesList();
  }, [hydrated, user, router, loadGamesList]);

  useEffect(() => {
    if (!hydrated || user?.role !== "ADMIN") return;
    exchangeApi.adminListMarketDatasets().then((listing) => {
      setMarketDatasets(listing.datasets);
      setDatasetDirectory(listing.directory);
      setDatasetFilesOnDisk(listing.files_on_disk);
      if (!datasetId && listing.datasets[0]?.id) setDatasetId(String(listing.datasets[0].id));
    }).catch((err) => notify("err", err instanceof Error ? err.message : "Failed to load historical datasets"));
  }, [hydrated, user?.role, datasetId]);

  useEffect(() => {
    if (!selectedGameId || user?.role !== "ADMIN") return;
    refreshAdminWorkspace(selectedGameId);
    // Live market state arrives over the same authoritative socket the terminal
    // uses (the server publishes one tick per second). The REST snapshot is only a
    // safety net for a dropped socket, so it is polled slowly instead of pulling
    // five endpoints every second for data that had not changed.
    const live = setInterval(() => {
      refreshSurveillance(selectedGameId);
    }, 5000);
    const reference = setInterval(() => {
      refreshAdminReference(selectedGameId);
    }, 10000);
    return () => {
      clearInterval(live);
      clearInterval(reference);
    };
  }, [selectedGameId, user?.role, refreshAdminWorkspace, refreshSurveillance, refreshAdminReference]);

  const runAction = async (fn: () => Promise<void>) => {
    setBusy(true);
    try {
      await fn();
      await loadGamesList();
      if (selectedGameId) await refreshAdminWorkspace(selectedGameId);
    } catch (err) {
      notify("err", err instanceof Error ? err.message : "Operation failed");
    } finally {
      setBusy(false);
    }
  };

  const activeGame = games.find((g) => g.game_id === selectedGameId);

  if (!hydrated || !user || user.role !== "ADMIN") {
    return (
      <div className="min-h-screen bg-terminal-bg flex items-center justify-center font-mono text-xs text-terminal-muted">
        VERIFYING TOURNAMENT DIRECTOR CREDENTIALS...
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-terminal-bg text-terminal-text flex flex-col">
      {/* Top Simulation & Control Room Header */}
      <div className="bg-[#0D131F] border-b border-terminal-border px-4 py-1.5 flex items-center justify-between text-[11px]">
        <div className="flex items-center gap-2 text-terminal-orange font-mono font-bold">
          <ShieldAlert className="w-3.5 h-3.5" />
          QUANTRELIC ANALYTICS • MTT TOURNAMENT DIRECTOR CONTROL ROOM (SIMULATED EXCHANGE)
        </div>
        <div className="flex items-center gap-3">
          <Link
            href="/terminal"
            className="inline-flex items-center gap-1 text-slate-300 hover:text-terminal-orange font-mono"
          >
            <Terminal className="w-3.5 h-3.5" />
            Observer Terminal View
          </Link>
          <button
            onClick={() => {
              logout();
              router.push("/");
            }}
            className="text-rose-300 hover:text-rose-200 font-mono"
          >
            Sign Out
          </button>
        </div>
      </div>

      {/* Command Bar */}
      <header className="bg-terminal-panel border-b border-terminal-border px-4 py-3 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="w-8 h-8 rounded bg-terminal-orange text-black font-mono font-black flex items-center justify-center text-xs">
            DIR
          </div>
          <div>
            <h1 className="text-sm font-bold uppercase tracking-wider text-white">
              Exchange Governance &amp; Surveillance Console
            </h1>
            <div className="text-[11px] text-terminal-muted font-mono">
              Every administrative action writes a SHA-256 hash-chained PostgreSQL audit record
            </div>
          </div>

          <select
            aria-label="Select Game to Manage"
            value={selectedGameId}
            onChange={(e) => setSelectedGameId(e.target.value)}
            className="ml-2 bg-terminal-elevated border border-terminal-borderBright rounded px-3 py-1.5 text-xs font-mono text-white"
          >
            {games.map((g) => (
              <option key={g.game_id} value={g.game_id}>
                [{g.code}] {g.name} ({g.status})
              </option>
            ))}
          </select>
        </div>

        {/* Live Game Clock & Invariant Pill */}
        {surveillance && (
          <div className="flex items-center gap-3 font-mono text-xs">
            <div className="px-2.5 py-1 rounded bg-terminal-elevated border border-terminal-border">
              STATUS: <strong className="text-terminal-orange">{surveillance.status}</strong>{" "}
              {(surveillance.status === "MAIN_TRADING" ||
                surveillance.status === "SHORT_SETTLEMENT") && (
                <span className="ml-1 text-emerald-400 font-bold">
                  {formatCountdown(surveillance.clock.remaining_phase_sec)}
                </span>
              )}
            </div>
            <div
              className={`px-2.5 py-1 rounded border flex items-center gap-1.5 font-bold ${
                surveillance.invariants.passed
                  ? "bg-emerald-500/15 border-emerald-500/40 text-emerald-300"
                  : "bg-rose-500/20 border-rose-500 text-rose-200 animate-pulse"
              }`}
            >
              <CheckCircle2 className="w-3.5 h-3.5" />
              {surveillance.invariants.passed
                ? `LEDGERS CONSERVED (${surveillance.invariants.participant_count} SEATS)`
                : `INVARIANT ALERT (${surveillance.invariants.violations.length})`}
            </div>
            <button
              onClick={() => refreshAdminWorkspace(selectedGameId)}
              className="p-1.5 rounded border border-terminal-border hover:border-terminal-orange text-terminal-muted hover:text-white"
              title="Refresh Now"
            >
              <RefreshCw className="w-3.5 h-3.5" />
            </button>
          </div>
        )}
      </header>

      {/* Module Navigation */}
      <div className="bg-[#080B12] border-b border-terminal-border px-4 flex items-center gap-2 overflow-x-auto">
        {(
          [
            { id: "SURVEILLANCE", label: "Live Exchange Surveillance", icon: Activity },
            { id: "LIFECYCLE", label: "Game Setup & Emergency Controls", icon: Sliders },
            { id: "AUDIT", label: "Immutable SHA-256 Audit Trail", icon: FileCheck2 },
          ] as const
        ).map((m) => {
          const Icon = m.icon;
          return (
            <button
              key={m.id}
              onClick={() => setTab(m.id)}
              className={`inline-flex items-center gap-1.5 px-3.5 py-2.5 text-xs font-bold border-b-2 transition whitespace-nowrap ${
                tab === m.id
                  ? "border-terminal-orange text-terminal-orange bg-terminal-orange/5"
                  : "border-transparent text-terminal-muted hover:text-white"
              }`}
            >
              <Icon className="w-3.5 h-3.5" />
              {m.label}
            </button>
          );
        })}
      </div>

      {bannerMsg && (
        <div
          className={`mx-4 mt-3 px-4 py-2 rounded border text-xs font-mono ${
            bannerMsg.tone === "ok"
              ? "bg-emerald-500/15 border-emerald-500/40 text-emerald-200"
              : "bg-rose-500/15 border-rose-500/40 text-rose-200"
          }`}
        >
          {bannerMsg.text}
        </div>
      )}

      <main className="flex-1 p-4 max-w-[1600px] w-full mx-auto space-y-4">
        {/* TAB 1: LIVE EXCHANGE SURVEILLANCE */}
        {tab === "SURVEILLANCE" && surveillance && (
          <div className="space-y-4">
            {/* Stock Books & Borrow Pools */}
            <div className="bg-terminal-panel border border-terminal-border rounded overflow-hidden">
              <div className="px-4 py-2.5 border-b border-terminal-border bg-[#090D15] text-xs font-bold uppercase tracking-wider text-white">
                5-Equity Market Microstructure &amp; Central Borrow Pool Telemetry
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-left font-mono text-xs">
                  <thead className="bg-[#070A10] text-[10px] uppercase text-terminal-muted">
                    <tr>
                      <th className="px-4 py-2">Symbol</th>
                      <th className="px-4 py-2 text-right">Last Traded</th>
                      <th className="px-4 py-2 text-right">Fundamental Ref</th>
                      <th className="px-4 py-2 text-right">Official MTM</th>
                      <th className="px-4 py-2 text-right">Best Bid × Ask</th>
                      <th className="px-4 py-2 text-right">Borrowed / Pool</th>
                      <th className="px-4 py-2 text-right">Pool Rem</th>
                      <th className="px-4 py-2 text-right">Open Orders</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-terminal-border/50">
                    {surveillance.stocks.map((st) => (
                      <tr key={st.symbol} className="hover:bg-white/[0.02]">
                        <td className="px-4 py-2 font-bold text-terminal-orange">{st.symbol}</td>
                        <td className="px-4 py-2 text-right text-white">
                          {st.ltp ? formatPrice(st.ltp) : "—"}
                        </td>
                        <td className="px-4 py-2 text-right text-amber-300">
                          {formatPrice(st.ref_price)}
                        </td>
                        <td className="px-4 py-2 text-right text-sky-300">
                          {formatPrice(st.mtm_price)}
                        </td>
                        <td className="px-4 py-2 text-right">
                          {st.best_bid ? Number(st.best_bid).toFixed(2) : "—"} ×{" "}
                          {st.best_ask ? Number(st.best_ask).toFixed(2) : "—"}
                        </td>
                        <td className="px-4 py-2 text-right">
                          {formatQty(st.pool_borrowed)} / {formatQty(st.pool_total)}
                        </td>
                        <td className="px-4 py-2 text-right text-emerald-300 font-bold">
                          {formatQty(st.pool_remaining)} sh
                        </td>
                        <td className="px-4 py-2 text-right">{st.open_orders}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            <div className="grid grid-cols-1 xl:grid-cols-12 gap-4">
              {/* Participant Risk & Margin Surveillance */}
              <div className="xl:col-span-7 bg-terminal-panel border border-terminal-border rounded overflow-hidden">
                <div className="px-4 py-2.5 border-b border-terminal-border bg-[#090D15] text-xs font-bold uppercase tracking-wider text-white">
                  Participant Net Worth, Margin Exposure &amp; Solvency Matrix
                </div>
                <div className="overflow-x-auto max-h-[420px]">
                  <table className="w-full text-left font-mono text-xs">
                    <thead className="bg-[#070A10] text-[10px] uppercase text-terminal-muted">
                      <tr>
                        <th className="px-3 py-2">Seat</th>
                        <th className="px-3 py-2 font-sans">Competitor</th>
                        <th className="px-3 py-2 text-right">Net Worth</th>
                        <th className="px-3 py-2 text-right">Avail Cash</th>
                        <th className="px-3 py-2 text-right">Short Liab</th>
                        <th className="px-3 py-2 text-right">Margin Calls</th>
                        <th className="px-3 py-2 text-right">Unfunded Debt</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-terminal-border/50">
                      {surveillance.participants.map((p) => (
                        <tr key={p.game_participant_id} className="hover:bg-white/[0.02]">
                          <td className="px-3 py-1.5 text-terminal-orange">{p.tournament_code}</td>
                          <td className="px-3 py-1.5 font-sans text-white font-semibold">
                            {p.display_name}
                          </td>
                          <td className="px-3 py-1.5 text-right font-bold text-white tabular-nums">
                            {formatINR(p.net_worth)}
                          </td>
                          <td className="px-3 py-1.5 text-right tabular-nums">
                            {formatINR(p.available_cash)}
                          </td>
                          <td className="px-3 py-1.5 text-right text-rose-300 tabular-nums">
                            {formatINR(p.short_liability)}
                          </td>
                          <td className="px-3 py-1.5 text-right">
                            {p.margin_call_positions > 0 ? (
                              <span className="px-1.5 py-0.5 rounded bg-rose-500/20 text-rose-300 font-bold">
                                {p.margin_call_positions} CALL
                              </span>
                            ) : (
                              <span className="text-emerald-400">OK</span>
                            )}
                          </td>
                          <td className="px-3 py-1.5 text-right text-rose-400">
                            {toNum(p.unfunded_debt) > 0 ? formatINR(p.unfunded_debt) : "—"}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>

              {/* Full Non-Anonymized Surveillance Trade Tape */}
              <div className="xl:col-span-5 bg-terminal-panel border border-terminal-border rounded overflow-hidden">
                <div className="px-4 py-2.5 border-b border-terminal-border bg-[#090D15] text-xs font-bold uppercase tracking-wider text-white">
                  Full Non-Anonymized P2P Trade Tape (Anti-Collusion Feed)
                </div>
                <div className="overflow-x-auto max-h-[420px]">
                  <table className="w-full text-left font-mono text-xs">
                    <thead className="bg-[#070A10] text-[10px] uppercase text-terminal-muted">
                      <tr>
                        <th className="px-3 py-2">Time</th>
                        <th className="px-3 py-2">Stock</th>
                        <th className="px-3 py-2 text-right">Px × Qty</th>
                        <th className="px-3 py-2">Buyer ↔ Seller</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-terminal-border/50">
                      {surveillance.recent_trades.map((tr) => (
                        <tr key={tr.trade_id} className="hover:bg-white/[0.02]">
                          <td className="px-3 py-1.5 text-terminal-muted">
                            {new Date(tr.executed_at).toLocaleTimeString("en-IN", { hour12: false })}
                          </td>
                          <td className="px-3 py-1.5 font-bold text-white">{tr.symbol}</td>
                          <td className="px-3 py-1.5 text-right tabular-nums">
                            ₹{Number(tr.price).toFixed(2)} × {tr.quantity}
                          </td>
                          <td className="px-3 py-1.5 text-[11px]">
                            <span className="text-emerald-300">{tr.buyer_username}</span>
                            <span className="text-terminal-muted"> ↔ </span>
                            <span className="text-rose-300">{tr.seller_username}</span>
                            {tr.is_forced && (
                              <span className="ml-1 px-1 rounded bg-rose-500/20 text-rose-300 text-[9px]">
                                LIQ
                              </span>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          </div>
        )}

        {/* TAB 3: GAME SETUP, CONFIG & EMERGENCY LIFECYCLE CONTROLS */}
        {tab === "LIFECYCLE" && (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 text-xs">
            {/* Lifecycle & Emergency Controls on Selected Game */}
            <div className="bg-terminal-panel border border-terminal-border rounded p-5 space-y-4">
              <div className="font-bold uppercase tracking-wider text-terminal-orange flex items-center gap-2">
                <Shield className="w-4 h-4" />
                Live Phase &amp; Emergency Circuit Controls ({activeGame?.code})
              </div>

              <div className="rounded border border-terminal-border p-3 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="font-bold text-white uppercase">Historical OHLC dataset mapping</div>
                  <span className="font-mono text-[10px] text-terminal-muted break-all">
                    {datasetDirectory || "data/market/historical"}
                  </span>
                </div>
                <p className="text-[10px] text-terminal-muted">
                  Drop Excel/CSV files into the market-data directory, then import. The workbook sequence is kept as
                  record numbers, never as calendar dates. One workbook drives exactly one equity.
                </p>
                <div className="text-[10px] font-mono text-terminal-muted">
                  {datasetFilesOnDisk.length === 0
                    ? "No source file found in the directory."
                    : `On disk: ${datasetFilesOnDisk.join(", ")}`}
                </div>
                <div className="flex flex-wrap gap-2">
                  <button disabled={busy} type="button" onClick={() => runAction(async () => {
                    const res = await exchangeApi.adminImportMarketDatasets();
                    const listing = await exchangeApi.adminListMarketDatasets();
                    setMarketDatasets(listing.datasets);
                    setDatasetDirectory(listing.directory);
                    setDatasetFilesOnDisk(listing.files_on_disk);
                    if (listing.datasets[0]?.id) setDatasetId(String(listing.datasets[0].id));
                    const failures = res.errors.length;
                    const rejected = listing.datasets.reduce((sum, d) => sum + d.rejected_record_count, 0);
                    notify(failures || rejected ? "err" : "ok",
                      `Import complete: ${listing.datasets.length} dataset(s), ${rejected} rejected record(s), ${failures} file error(s).`);
                  })} className="px-3 py-1.5 rounded border border-terminal-orange text-terminal-orange font-bold">SCAN / IMPORT FILES</button>
                  <select aria-label="Dataset to assign" value={datasetId} onChange={(e) => setDatasetId(e.target.value)}
                    className="min-w-40 flex-1 bg-[#070A10] border border-terminal-border rounded px-2 py-1 text-white">
                    <option value="">No imported dataset</option>
                    {marketDatasets.map((d) => <option key={d.id} value={d.id}>
                      {d.filename} ({d.record_count} rows{d.rejected_record_count ? `, ${d.rejected_record_count} rejected` : ""})
                    </option>)}
                  </select>
                  <select aria-label="Equity for historical OHLC mapping" value={datasetSymbol} onChange={(e) => setDatasetSymbol(e.target.value)}
                    className="bg-[#070A10] border border-terminal-border rounded px-2 py-1 text-white">
                    {["RELIANCE", "ICICIBANK", "TATAMOTORS", "SUNPHARMA", "INFY"].map((s) => <option key={s}>{s}</option>)}
                  </select>
                  <input aria-label="Historical record count" type="number" min="1"
                    max={Math.max(1, (marketDatasets.find((d) => d.id === datasetId)?.record_count ?? 478) - 1)}
                    value={historicalRecordCount}
                    onChange={(e) => setHistoricalRecordCount(e.target.value)}
                    className="w-24 bg-[#070A10] border border-terminal-border rounded px-2 py-1 text-white" />
                  <button type="button" disabled={busy || !datasetId || !["DRAFT", "LOBBY"].includes(activeGame?.status ?? "")}
                    onClick={() => runAction(async () => {
                      const selected = marketDatasets.find((d) => d.id === datasetId);
                      const recordCount = selected?.record_count ?? 478;
                      const mapped = await exchangeApi.adminMapMarketDataset(selectedGameId, {
                        symbol: datasetSymbol, dataset_id: datasetId,
                        historical_record_count: Math.max(1, Math.min(recordCount - 1, Math.trunc(toNum(historicalRecordCount, 80)))),
                        reason: actionReason,
                      });
                      notify("ok", `${String(mapped.dataset_filename)} mapped to ${datasetSymbol}: ${String(mapped.historical_record_count)} historical + ${String(mapped.playback_records)} live rows.`);
                    })} className="px-3 py-1.5 rounded bg-terminal-orange text-black font-bold">MAP TO STOCK</button>
                  <button type="button" disabled={busy || !datasetAssignment?.mappings.length || !["DRAFT", "LOBBY"].includes(activeGame?.status ?? "")}
                    onClick={() => runAction(async () => {
                      await exchangeApi.adminClearMarketDataset(selectedGameId, {
                        symbol: datasetSymbol, reason: actionReason,
                      });
                      notify("ok", `${datasetSymbol} returned to the independent synthetic generator.`);
                    })} className="px-3 py-1.5 rounded border border-rose-500 text-rose-300 font-bold">RESET</button>
                </div>
                {datasetAssignment?.mappings.length ? (
                  <div className="rounded border border-terminal-border bg-[#070A10] p-2 font-mono text-[10px] text-slate-300 space-y-1">
                    {datasetAssignment.mappings.map((m) => <div key={m.symbol} className="flex flex-wrap gap-x-3">
                      <span className="text-terminal-orange font-bold">{m.symbol}</span>
                      <span>{m.dataset_filename}</span>
                      <span>{m.record_count} source rows</span>
                      <span>history {m.historical_record_count}</span>
                      <span>live {m.playback_records} × 10s</span>
                      {m.rejected_record_count > 0 && <span className="text-rose-300">{m.rejected_record_count} rejected</span>}
                    </div>)}
                    <div className="text-terminal-muted">
                      {datasetAssignment.locked
                        ? "Mapping locked: authoritative playback has started."
                        : "Mapping editable while the game is in drafting/lobby."}
                      {" "}Other four equities use the seeded synthetic OHLC generator.
                    </div>
                  </div>
                ) : <div className="text-[10px] text-terminal-muted">
                  No workbook assigned: all five equities use the independent synthetic OHLC generator.
                </div>}
                {(() => {
                  const selected = marketDatasets.find((d) => d.id === datasetId);
                  if (!selected) return null;
                  const bullish = Number(selected.validation?.bullish_candles ?? 0);
                  const bearish = Number(selected.validation?.bearish_candles ?? 0);
                  const neutral = Number(selected.validation?.neutral_candles ?? 0);
                  const failures = Array.isArray(selected.validation?.ohlc_failures)
                    ? (selected.validation.ohlc_failures as unknown[]).length : 0;
                  return <div className="rounded border border-terminal-border bg-[#070A10] p-2 font-mono text-[10px] text-slate-300 space-y-1">
                    <div className="text-white font-bold">{selected.filename} • SHA-256 {selected.sha256.slice(0, 12)}…</div>
                    <div>{selected.record_count} accepted / {selected.rejected_record_count} rejected • {bullish} bullish, {bearish} bearish, {neutral} neutral candles • {failures} OHLC invariant failures</div>
                    <div>First: REC {selected.first_record?.sequence_label} O {selected.first_record?.open} H {selected.first_record?.high} L {selected.first_record?.low} C {selected.first_record?.close}</div>
                    <div>Last: REC {selected.last_record?.sequence_label} O {selected.last_record?.open} H {selected.last_record?.high} L {selected.last_record?.low} C {selected.last_record?.close}</div>
                    <div className="text-terminal-muted">Source values are persisted exactly; invalid rows are flagged, never repaired.</div>
                  </div>;
                })()}
                <div className="text-[10px] text-terminal-muted">
                  History split default 80 • Remaining source rows replay one per 10-second candle
                  ({(478 - 80) * 10}s of coverage by default). Changes lock when playback starts.
                </div>
              </div>

              <div>
                <label className="block text-[10px] font-mono uppercase text-terminal-muted mb-1">
                  Mandatory Audit Reason (Recorded in Immutable Ledger)
                </label>
                <input
                  type="text"
                  value={actionReason}
                  onChange={(e) => setActionReason(e.target.value)}
                  className="w-full bg-[#070A10] border border-terminal-borderBright rounded px-3 py-2 text-white font-mono"
                />
              </div>

              <div className="grid grid-cols-2 gap-2.5 font-mono">
                <button
                  disabled={busy}
                  onClick={() =>
                    runAction(async () => {
                      await exchangeApi.adminLifecycleAction(selectedGameId, "start", actionReason);
                      notify("ok", "Started Phase A (45m Main Trading)!");
                    })
                  }
                  className="py-2.5 px-3 rounded bg-emerald-500 hover:bg-emerald-400 text-black font-black flex items-center justify-center gap-1.5 col-span-2"
                >
                  <Play className="w-3.5 h-3.5" />
                  1. START PHASE A (45m MAIN TRADING)
                </button>

                <button
                  disabled={busy}
                  onClick={() =>
                    runAction(async () => {
                      await exchangeApi.adminLifecycleAction(selectedGameId, "pause", actionReason);
                      notify("ok", "Trading paused via circuit breaker.");
                    })
                  }
                  className="py-2.5 px-3 rounded bg-amber-500/20 border border-amber-500/40 text-amber-300 font-bold flex items-center justify-center gap-1.5"
                >
                  <Pause className="w-3.5 h-3.5" />
                  PAUSE (CIRCUIT BREAKER)
                </button>

                <button
                  disabled={busy}
                  onClick={() =>
                    runAction(async () => {
                      await exchangeApi.adminLifecycleAction(selectedGameId, "resume", actionReason);
                      notify("ok", "Resumed trading clock.");
                    })
                  }
                  className="py-2.5 px-3 rounded bg-emerald-500/20 border border-emerald-500/40 text-emerald-300 font-bold"
                >
                  RESUME TRADING
                </button>

                <button
                  disabled={busy}
                  onClick={() =>
                    runAction(async () => {
                      await exchangeApi.adminLifecycleAction(
                        selectedGameId,
                        "start-settlement",
                        actionReason
                      );
                      notify("ok", "Transitioned to Phase B (5m Close-Only Short Settlement)!");
                    })
                  }
                  className="py-2.5 px-3 rounded bg-terminal-orange text-black font-black"
                >
                  2. ENTER PHASE B (5m SETTLE)
                </button>

                <button
                  disabled={busy}
                  onClick={() =>
                    runAction(async () => {
                      await exchangeApi.adminLifecycleAction(selectedGameId, "finalize", actionReason);
                      notify("ok", "Finalized short liquidations & locked official rankings!");
                    })
                  }
                  className="py-2.5 px-3 rounded bg-sky-400 text-black font-black"
                >
                  3. FINALIZE &amp; LOCK RANKINGS
                </button>
              </div>

              <div className="pt-3 border-t border-terminal-border">
                <button
                  disabled={busy}
                  onClick={() =>
                    runAction(async () => {
                      const res = await exchangeApi.adminCancelAllOrders(selectedGameId, actionReason);
                      notify("ok", `Emergency cancelled ${res.cancelled_orders} open orders & released reservations.`);
                    })
                  }
                  className="w-full py-2.5 rounded bg-rose-500/20 border border-rose-500/50 hover:bg-rose-500/30 text-rose-200 font-mono font-bold flex items-center justify-center gap-2"
                >
                  <Trash2 className="w-4 h-4" />
                  EMERGENCY CANCEL ALL RESTING OPEN ORDERS
                </button>
              </div>
            </div>

            {/* Create New Tournament Instance */}
            <div className="bg-terminal-panel border border-terminal-border rounded p-5 space-y-3">
              <div className="font-bold uppercase tracking-wider text-white flex items-center gap-1.5">
                <Plus className="w-4 h-4 text-terminal-orange" />
                Provision New Tournament Round / Heat
              </div>

              <div className="grid grid-cols-2 gap-3 font-mono">
                <div>
                  <label className="block text-[10px] text-terminal-muted mb-1">GAME CODE</label>
                  <input
                    type="text"
                    value={newGameCode}
                    onChange={(e) => setNewGameCode(e.target.value.toUpperCase())}
                    className="w-full bg-[#070A10] border border-terminal-border rounded px-2.5 py-1.5 text-white"
                  />
                </div>
                <div>
                  <label className="block text-[10px] text-terminal-muted mb-1">GAME NAME</label>
                  <input
                    type="text"
                    value={newGameName}
                    onChange={(e) => setNewGameName(e.target.value)}
                    className="w-full bg-[#070A10] border border-terminal-border rounded px-2.5 py-1.5 text-white font-sans"
                  />
                </div>
                <div>
                  <label className="block text-[10px] text-terminal-muted mb-1">
                    PHASE A TRADING (SEC)
                  </label>
                  <input
                    type="number"
                    value={newTradingSec}
                    onChange={(e) => setNewTradingSec(e.target.value)}
                    className="w-full bg-[#070A10] border border-terminal-border rounded px-2.5 py-1.5 text-white"
                  />
                </div>
                <div>
                  <label className="block text-[10px] text-terminal-muted mb-1">
                    PHASE B SETTLEMENT (SEC)
                  </label>
                  <input
                    type="number"
                    value={newSettleSec}
                    onChange={(e) => setNewSettleSec(e.target.value)}
                    className="w-full bg-[#070A10] border border-terminal-border rounded px-2.5 py-1.5 text-white"
                  />
                </div>
                <div>
                  <label className="block text-[10px] text-terminal-muted mb-1">
                    BORROW POOL / STOCK
                  </label>
                  <input
                    type="number"
                    value={newPoolShares}
                    onChange={(e) => setNewPoolShares(e.target.value)}
                    className="w-full bg-[#070A10] border border-terminal-border rounded px-2.5 py-1.5 text-white"
                  />
                </div>
                <div>
                  <label className="block text-[10px] text-terminal-muted mb-1">
                    MAX PLAYER SHORT / STOCK
                  </label>
                  <input
                    type="number"
                    value={newShortLimit}
                    onChange={(e) => setNewShortLimit(e.target.value)}
                    className="w-full bg-[#070A10] border border-terminal-border rounded px-2.5 py-1.5 text-white"
                  />
                </div>
                <div>
                  <label className="block text-[10px] text-terminal-muted mb-1">
                    INITIAL MARGIN RATIO
                  </label>
                  <input
                    type="number"
                    step={0.05}
                    value={newInitMargin}
                    onChange={(e) => setNewInitMargin(e.target.value)}
                    className="w-full bg-[#070A10] border border-terminal-border rounded px-2.5 py-1.5 text-white"
                  />
                </div>
                <div>
                  <label className="block text-[10px] text-terminal-muted mb-1">
                    MAINTENANCE MARGIN RATIO
                  </label>
                  <input
                    type="number"
                    step={0.05}
                    value={newMaintMargin}
                    onChange={(e) => setNewMaintMargin(e.target.value)}
                    className="w-full bg-[#070A10] border border-terminal-border rounded px-2.5 py-1.5 text-white"
                  />
                </div>
                <div>
                  <label className="block text-[10px] text-terminal-muted mb-1">STARTING SIMULATED CASH PER PLAYER (₹)</label>
                  <input type="number" min="1" step="1000" value={newInitialCash}
                    onChange={(e) => setNewInitialCash(e.target.value)}
                    className="w-full bg-[#070A10] border border-terminal-border rounded px-2.5 py-1.5 text-white" />
                </div>
              </div>

              <button
                disabled={busy}
                onClick={() =>
                  runAction(async () => {
                    const created = await exchangeApi.adminCreateGame({
                      code: newGameCode,
                      name: newGameName,
                      trading_duration_sec: Math.trunc(toNum(newTradingSec, 2700)),
                      settlement_duration_sec: Math.trunc(toNum(newSettleSec, 300)),
                      default_short_pool_shares: Math.trunc(toNum(newPoolShares, 15000)),
                      short_position_limit_per_stock: Math.trunc(toNum(newShortLimit, 500)),
                      initial_margin_ratio: newInitMargin,
                      maintenance_margin_ratio: newMaintMargin,
                      initial_cash: newInitialCash,
                      // A session is quoted from the CSV datasets mapped to it after
                      // creation; there is no synthetic trajectory to select.
                    });
                    setSelectedGameId(created.game_id);
                    notify("ok", `Provisioned game ${created.code} with 5 simulated Indian stocks.`);
                  })
                }
                className="w-full py-2.5 rounded bg-terminal-orange hover:bg-terminal-orangeHover text-black font-mono font-black uppercase"
              >
                Create New Tournament Instance
              </button>
            </div>
          </div>
        )}

        {/* TAB 4: IMMUTABLE SHA-256 HASH-CHAINED AUDIT TRAIL */}
        {tab === "AUDIT" && (
          <div className="bg-terminal-panel border border-terminal-border rounded overflow-hidden">
            <div className="px-4 py-2.5 border-b border-terminal-border bg-[#090D15] flex justify-between items-center">
              <span className="text-xs font-bold uppercase tracking-wider text-white">
                PostgreSQL Trigger-Protected Immutable Audit Trail ({auditLogs.length} Recent Entries)
              </span>
              <span className="text-[10px] font-mono text-emerald-400">
                BEFORE UPDATE OR DELETE RAISE EXCEPTION TRIGGER ACTIVE
              </span>
            </div>
            <div className="overflow-x-auto max-h-[620px]">
              <table className="w-full text-left font-mono text-xs">
                <thead className="bg-[#070A10] text-[10px] uppercase text-terminal-muted">
                  <tr>
                    <th className="px-3 py-2">Seq</th>
                    <th className="px-3 py-2">Timestamp</th>
                    <th className="px-3 py-2">Role</th>
                    <th className="px-3 py-2">Event Type</th>
                    <th className="px-3 py-2 font-sans">Reason / Details</th>
                    <th className="px-3 py-2">SHA-256 Chain Hash</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-terminal-border/50">
                  {auditLogs.map((a) => (
                    <tr key={a.audit_id} className="hover:bg-white/[0.02]">
                      <td className="px-3 py-1.5 text-terminal-muted">#{a.seq_id}</td>
                      <td className="px-3 py-1.5 text-slate-300">
                        {new Date(a.created_at).toLocaleTimeString("en-IN", { hour12: false })}
                      </td>
                      <td className="px-3 py-1.5 text-terminal-orange">{a.actor_role}</td>
                      <td className="px-3 py-1.5 font-bold text-white">{a.event_type}</td>
                      <td className="px-3 py-1.5 font-sans text-slate-300 text-[11px]">
                        <div>{a.reason || "—"}</div>
                        <div className="font-mono text-[10px] text-terminal-muted truncate max-w-md">
                          {JSON.stringify(a.payload)}
                        </div>
                      </td>
                      <td className="px-3 py-1.5 text-[10px] text-emerald-400">
                        {a.entry_hash.slice(0, 18)}…
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </main>
    </div>
  );
}
