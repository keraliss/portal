import { FileText, RefreshCw, ShieldAlert, Zap } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import {
  clearLightningSwapProgress,
  getBalances,
  getLightningSwapProgress,
  listLightningSwapReports,
  listPendingLightningSwaps,
  recoverLightningSwaps,
  startLightningRoutedSwap,
  syncOfferbook,
} from "../../api/commands";
import { subscribe } from "../../api/transport";
import type {
  LightningSwapPhase,
  LightningSwapProgress,
  LightningSwapReport,
  PendingLightningSwap,
} from "../../api/types";
import { Checklist, type CheckState } from "../../components/ui/Checklist";
import {
  AmountTile,
  BalanceAmount,
  Card,
  CopyButton,
  Identifier,
  Notice,
  SatsAmount,
  StatusChip,
} from "../../components/ui/display";
import { Button, SegmentedToggle, TextField } from "../../components/ui/inputs";
import { advertisedFee, lightningRouters, LiveRouterPicker, type LnRouterOption, routerFits } from "../../lib/lightning-routers";
import { routerName } from "../../lib/market-format";
import { formatNumber, parsePositiveSats } from "../../lib/wallet-format";
import { chainName, useConnectionStore } from "../../store/connection";
import { useToastStore } from "../../store/toast";
import { useWalletCacheStore } from "../../store/wallet-cache";
import { SwapCircuit } from "./circuit/SwapCircuit";
import type { CircuitView } from "./circuit/useSwapCircuit";

const CONFIRM_OPTIONS = ["1", "2", "3", "6"] as const;
const POLL_MS = 2_000;
const STEPS = [
  "Negotiate both hops",
  "Fund hop 1 HTLC",
  "Route over Lightning",
  "Claim hop 2 on-chain",
];

function phaseIndex(phase: LightningSwapPhase): number {
  switch (phase) {
    case "negotiating":
      return 0;
    case "funding":
      return 1;
    case "routing":
      return 2;
    case "claiming":
      return 3;
    case "finished":
      return 4;
    case "failed":
      return -1;
  }
}

function phaseTitle(phase: LightningSwapPhase): string {
  switch (phase) {
    case "negotiating":
      return "Negotiating";
    case "funding":
      return "Funding";
    case "routing":
      return "Routing";
    case "claiming":
      return "Claiming";
    case "finished":
      return "Complete";
    case "failed":
      return "Failed";
  }
}

function buildCircuitView(
  progress: LightningSwapProgress,
  labelFor: (addr: string | null) => string,
): CircuitView {
  const idx = phaseIndex(progress.phase);
  const complete = progress.phase === "finished";
  const failed = progress.phase === "failed";
  const rep = progress.report;

  const firstAddr = rep?.firstRouter ?? progress.firstRouter;
  const secondAddr = rep?.secondRouter ?? progress.secondRouter;
  const sent = rep?.sentSats ?? progress.amountSats;
  const received = rep?.receivedSats ?? progress.amountSats;
  const routerFees = rep ? rep.firstFeeSats + rep.secondFeeSats : 0;
  const fundingTxid = progress.fundingOutpoint?.split(":")[0] ?? "";
  const claimTxid = progress.claimTxid ?? "";

  const hop1Stage = complete
    ? ("settled" as const)
    : idx >= 2
      ? ("routed" as const)
      : idx === 1
        ? ("confirming" as const)
        : ("handshaking" as const);
  const hop2Stage = complete
    ? ("settled" as const)
    : idx >= 2
      ? ("confirming" as const)
      : ("negotiated" as const);

  const act = complete
    ? "settle"
    : idx >= 3
      ? "finalizing"
      : idx >= 2
        ? "route"
        : "fund";

  return {
    routerCount: 2,
    act,
    committed: Boolean(progress.fundingOutpoint),
    complete,
    failed,
    hops: [
      {
        index: 0,
        address: firstAddr ?? "Auto · Hop 1",
        label: labelFor(firstAddr) || "Hop 1 (auto)",
        stage: hop1Stage,
        tone: complete ? "success" : failed ? "danger" : idx >= 2 ? "success" : "active",
      },
      {
        index: 1,
        address: secondAddr ?? "Auto · Hop 2",
        label: labelFor(secondAddr) || "Hop 2 (auto)",
        stage: hop2Stage,
        tone: complete ? "success" : failed ? "danger" : idx >= 2 ? "active" : "idle",
      },
    ],
    edges: [
      {
        index: 0,
        stage: complete || idx >= 2 ? "confirmed" : idx === 1 ? "confirming" : "broadcast",
        tone: complete || idx >= 2 ? "success" : failed ? "danger" : "active",
        amountSats: sent,
        contractCount: 1,
        txids: fundingTxid ? [fundingTxid] : [],
      },
      {
        index: 1,
        stage: complete || idx >= 3 ? "confirmed" : idx === 2 ? "confirming" : "pending",
        tone: complete || idx >= 3 ? "success" : idx === 2 ? "active" : "idle",
        amountSats: rep ? rep.receivedSats + rep.secondFeeSats : received,
        contractCount: 1,
        txids: [],
      },
      {
        index: 2,
        stage: complete ? "confirmed" : idx === 3 ? "confirming" : "pending",
        tone: complete ? "success" : idx === 3 ? "active" : "idle",
        amountSats: received,
        contractCount: 1,
        txids: claimTxid ? [claimTxid] : [],
      },
    ],
    focusIndex: complete || failed ? null : idx < 2 ? 0 : 1,
    liveEdgeIndex: complete || failed ? null : idx < 2 ? 0 : idx === 2 ? 1 : 2,
    activity: failed
      ? progress.error ?? "Swap failed"
      : complete
        ? "Routed Lightning swap complete"
        : STEPS[Math.max(0, Math.min(idx, STEPS.length - 1))],
    title: phaseTitle(progress.phase),
    etaLabel: complete
      ? "Settled"
      : failed
        ? "Failed"
        : idx === 0
          ? "Negotiating"
          : idx === 1
            ? `Waiting for ${progress.minConfirmations} conf`
            : idx === 2
              ? "Routing over LN"
              : "Confirming claim",
    hopsConfirmed: complete ? 2 : idx >= 2 ? 1 : 0,
    sendAmountSats: sent,
    receiveAmountSats: received,
    totalFeeSats: routerFees,
    routerFeeSats: routerFees,
    miningFeeSats: 0,
    sweepTxid: complete && claimTxid ? claimTxid : undefined,
  };
}

export function LightningRoutedSwap() {
  const navigate = useNavigate();
  const pushToast = useToastStore((s) => s.push);
  const pushFailure = useToastStore((s) => s.pushFailure);
  const cachedSpendable = useWalletCacheStore((s) => s.balances?.spendable ?? 0);
  const [liveSpendable, setLiveSpendable] = useState<number | null>(null);
  const spendable = liveSpendable ?? cachedSpendable;

  const chain = chainName(useConnectionStore((s) => s.status));
  const supported = chain === "regtest" || chain === "signet";
  const [offers, setOffers] = useState<LnRouterOption[]>([]);
  const [syncingOffers, setSyncingOffers] = useState(false);
  const [reports, setReports] = useState<LightningSwapReport[]>([]);
  const [pending, setPending] = useState<PendingLightningSwap[]>([]);
  const [pendingError, setPendingError] = useState(false);
  const [reportsError, setReportsError] = useState(false);
  const [recovering, setRecovering] = useState(false);

  const [amountInput, setAmountInput] = useState("");
  const [firstSelected, setFirstSelected] = useState<string | null>(null);
  const [secondSelected, setSecondSelected] = useState<string | null>(null);
  const [minConfirms, setMinConfirms] = useState<(typeof CONFIRM_OPTIONS)[number]>("1");
  const [starting, setStarting] = useState(false);
  const [progress, setProgress] = useState<LightningSwapProgress | null>(null);

  const [offersError, setOffersError] = useState(false);
  const [progressError, setProgressError] = useState(false);
  const [recoveryRows, setRecoveryRows] = useState<string[]>([]);

  const loadOffers = useCallback(async () => {
    try {
      setOffers(await lightningRouters());
      setOffersError(false);
    } catch {
      setOffersError(true);
    }
  }, []);

  const loadSideData = useCallback(async () => {
    const [reps, pend] = await Promise.allSettled([listLightningSwapReports(), listPendingLightningSwaps()]);
    setReportsError(reps.status === "rejected");
    if (reps.status === "fulfilled") setReports(reps.value);
    setPendingError(pend.status === "rejected");
    if (pend.status === "fulfilled") setPending(pend.value);
  }, []);

  const loadProgress = useCallback(async () => {
    try {
      const next = await getLightningSwapProgress();
      setProgress(next);
      setProgressError(false);
    } catch {
      setProgressError(true);
    }
  }, []);

  const loadBalance = useCallback(async () => {
    try {
      const b = await getBalances();
      setLiveSpendable(b.spendable);
    } catch {
      // Keep cached spendable when balance read fails.
    }
  }, []);

  useEffect(() => {
    void loadOffers();
    void loadSideData();
    void loadProgress();
    void loadBalance();
  }, [loadOffers, loadSideData, loadProgress, loadBalance]);

  useEffect(() => {
    if (!pending.length) return;
    const timer = setInterval(() => void loadSideData(), 30_000);
    return () => clearInterval(timer);
  }, [pending.length, loadSideData]);

  const running =
    progress !== null &&
    progress.phase !== "finished" &&
    progress.phase !== "failed";

  useEffect(() => {
    if (!running) return;
    const id = setInterval(() => void loadProgress(), POLL_MS);
    return () => clearInterval(id);
  }, [running, loadProgress]);

  useEffect(() => {
    const refresh = () => {
      void loadProgress();
      void loadSideData();
      void loadBalance();
    };
    const listeners = [
      subscribe("ln-swap://finished", refresh),
      subscribe("ln-swap://failed", refresh),
    ];
    return () => {
      for (const listener of listeners) void listener.then((stop) => stop());
    };
  }, [loadProgress, loadSideData, loadBalance]);

  async function refreshOffers() {
    setSyncingOffers(true);
    try {
      await syncOfferbook();
      await loadOffers();
    } catch (e) {
      pushFailure(e, "Could not refresh offers.");
    } finally {
      setSyncingOffers(false);
    }
  }

  async function runRecovery() {
    if (recovering) return;
    setRecovering(true);
    setRecoveryRows([]);
    try {
      const lines = await recoverLightningSwaps();
      setRecoveryRows(lines);
      if (!lines.length) pushToast("success", "No Lightning swaps need recovery.");
    } catch (e) {
      pushFailure(e, "Lightning recovery failed.");
    } finally {
      await loadSideData();
      void loadBalance();
      setRecovering(false);
    }
  }

  const parsedAmount = parsePositiveSats(amountInput);
  const invalidAmount = !!amountInput.trim() && parsedAmount === null;
  const amount = parsedAmount ?? 0;
  const routers = useMemo(
    () => offers.filter((r) => r.requiredConfirms <= Number(minConfirms)),
    [offers, minConfirms],
  );

  // Resolve the cheapest feasible distinct (Hop 1, Hop 2) pair so Auto never picks a dual-role
  // router for Hop 2 when it is the only router able to serve Hop 1.
  const { resolvedHop1, resolvedHop2, hop1Fee, hop2Fee, middleAmount } = useMemo(() => {
    const hop2Candidates = secondSelected
      ? routers.filter((r) => r.address === secondSelected && routerFits(r, amount, "out"))
      : routers.filter((r) => routerFits(r, amount, "out"));

    let best: {
      hop1: LnRouterOption;
      hop2: LnRouterOption;
      f1: number;
      f2: number;
      mid: number;
    } | null = null;

    for (const hop2 of hop2Candidates) {
      const f2 = amount > 0 ? advertisedFee(hop2.terms, amount) : 0;
      const mid = amount > 0 ? amount + f2 : 0;
      const hop1Candidates = firstSelected
        ? routers.filter(
            (r) =>
              r.address === firstSelected &&
              r.address !== hop2.address &&
              routerFits(r, mid, "in"),
          )
        : routers.filter(
            (r) => r.address !== hop2.address && routerFits(r, mid, "in"),
          );
      for (const hop1 of hop1Candidates) {
        const f1 = mid > 0 ? advertisedFee(hop1.terms, mid) : 0;
        const total = f1 + f2;
        if (!best || total < best.f1 + best.f2) {
          best = { hop1, hop2, f1, f2, mid };
        }
      }
    }

    if (best) {
      return {
        resolvedHop1: best.hop1,
        resolvedHop2: best.hop2,
        hop1Fee: best.f1,
        hop2Fee: best.f2,
        middleAmount: best.mid,
      };
    }

    // No valid pair: surface whichever single hop is still valid so the user sees which side failed.
    const fallbackHop2 =
      [...hop2Candidates].sort((a, b) => advertisedFee(a.terms, amount) - advertisedFee(b.terms, amount))[0] ??
      null;
    const f2 = fallbackHop2 && amount > 0 ? advertisedFee(fallbackHop2.terms, amount) : 0;
    const mid = amount > 0 ? amount + f2 : 0;
    const fallbackHop1 = firstSelected
      ? routers.find(
          (r) =>
            r.address === firstSelected &&
            r.address !== fallbackHop2?.address &&
            routerFits(r, mid, "in"),
        ) ?? null
      : routers
          .filter((r) => r.address !== fallbackHop2?.address && routerFits(r, mid, "in"))
          .sort((a, b) => advertisedFee(a.terms, mid) - advertisedFee(b.terms, mid))[0] ?? null;
    const f1 = fallbackHop1 && mid > 0 ? advertisedFee(fallbackHop1.terms, mid) : 0;

    return {
      resolvedHop1: fallbackHop1,
      resolvedHop2: fallbackHop2,
      hop1Fee: f1,
      hop2Fee: f2,
      middleAmount: mid,
    };
  }, [routers, firstSelected, secondSelected, amount]);

  const totalRouterFees = hop1Fee + hop2Fee;
  const totalCommitted = amount > 0 ? amount + totalRouterFees : 0;

  const swapInCount = routers.filter((r) => r.terms.swapIn).length;
  const swapOutCount = routers.filter((r) => r.terms.swapOut).length;
  const bothReady = supported && !pendingError && !pending.length && !offersError && !progressError && Boolean(resolvedHop1 && resolvedHop2) && amount > 0;

  const problem = invalidAmount
    ? "Enter a whole number of sats."
    : amount <= 0
      ? null
      : routers.length < 2
        ? "A routed swap needs two online Lightning routers that accept the selected confirmation count."
        : !resolvedHop2
          ? `No online Lightning → On-chain router fits ${formatNumber(amount)} sats.`
          : !resolvedHop1
            ? `No distinct On-chain → Lightning router fits ${formatNumber(middleAmount)} sats.`
            : totalCommitted > spendable
              ? `Not enough funds: swap commits ${formatNumber(totalCommitted)} sats (+ on-chain fee) and the wallet can spend ${formatNumber(spendable)}.`
              : null;

  async function start() {
    if (!bothReady || !resolvedHop1 || !resolvedHop2 || problem || starting) return;
    setStarting(true);
    setRecoveryRows([]);
    try {
      await startLightningRoutedSwap({
        amountSats: amount,
        firstRouter: resolvedHop1.address,
        secondRouter: resolvedHop2.address,
        minConfirmations: Number(minConfirms),
      });
      await loadProgress();
    } catch (e) {
      pushFailure(e, "Could not start routed Lightning swap.");
    } finally {
      setStarting(false);
    }
  }

  async function resetProgress() {
    try {
      await clearLightningSwapProgress();
      setProgress(null);
      setAmountInput("");
    } catch (e) {
      pushFailure(e, "Could not clear swap status.");
    }
  }

  const labelFor = useCallback(
    (addr: string | null) => {
      if (!addr) return "";
      return routers.find((r) => r.address === addr)?.label ?? routerName(addr);
    },
    [routers],
  );

  const circuitView = useMemo(
    () => (progress ? buildCircuitView(progress, labelFor) : null),
    [progress, labelFor],
  );

  const idx = progress ? phaseIndex(progress.phase) : -1;
  const stepState = (i: number): CheckState => {
    if (!progress) return "idle";
    if (progress.phase === "finished") return "passed";
    if (progress.phase === "failed") {
      const failedAt = progress.claimTxid ? 3 : progress.swapId ? 2 : progress.fundingOutpoint ? 1 : 0;
      return i < failedAt ? "passed" : i === failedAt ? "failed" : "idle";
    }
    if (i < idx) return "passed";
    if (i === idx) return "running";
    return "idle";
  };

  return (
    <div className="flex flex-col gap-4">
      {!supported && (
        <Notice tone="warning">
          New routed Lightning swaps are limited to regtest and signet until OpenSwap fixes claim recovery.
        </Notice>
      )}
      {progressError && (
        <Notice tone="warning" action={<Button size="sm" onClick={() => void loadProgress()}>Retry</Button>}>
          Could not refresh Lightning swap progress. Check the swap before retrying.
        </Notice>
      )}
      {offersError && !running && (
        <Notice tone="warning" action={<Button size="sm" onClick={() => void loadOffers()}>Retry</Button>}>
          Could not load Lightning offers.
        </Notice>
      )}
      {recoveryRows.length > 0 && (
        <Notice tone="warning" action={<Button size="sm" onClick={() => setRecoveryRows([])}>Dismiss</Button>}>
          {recoveryRows.map((row) => <p className="break-all" key={row}>{row}</p>)}
        </Notice>
      )}
      {pendingError && !running && (
        <Notice tone="warning" action={<Button size="sm" variant="secondary" onClick={() => void loadSideData()}>Retry</Button>}>
          Could not check for unresolved Lightning swaps.
        </Notice>
      )}
      {pending.length > 0 && !running && !pendingError && (
        <Notice tone="warning" icon={<ShieldAlert size={15} strokeWidth={2} className="flex-none text-warning" />}>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <span>
              {pending.length} unresolved Lightning swap {pending.length === 1 ? "record" : "records"} in this wallet.
              Keep Portal open. It checks for claims and refunds every two minutes.
            </span>
            <Button size="sm" variant="secondary" loading={recovering} onClick={() => void runRecovery()}>
              Run Lightning recovery
            </Button>
          </div>
          {pending.map((record) => (
            <div key={record.swapId} className="mt-3 flex flex-col gap-1 border-t border-line pt-3">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <strong>{record.direction === "swap-in" ? "On-chain → Lightning" : "Lightning → On-chain"}</strong>
                {record.valueSat !== null && <SatsAmount sats={record.valueSat} />}
                <span>Refund delay {record.locktime} blocks</span>
                {record.direction === "swap-out" && (
                  <span>{record.claimAuthorized ? "Claim authorized" : "Awaiting claim authorization"}</span>
                )}
              </div>
              <span className="break-all font-mono text-[11px] text-muted">Swap ID {record.swapId}</span>
              {record.fundingOutpoint && (
                <span className="break-all font-mono text-[11px] text-muted">Funding output {record.fundingOutpoint}</span>
              )}
            </div>
          ))}
        </Notice>
      )}

      {progress && circuitView ? (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1fr)_360px]">
          <Card className="flex min-h-[540px] flex-col items-center justify-center border-line-strong p-6">
            <SwapCircuit view={circuitView} maxSize={640} />
          </Card>

          <Card className="flex flex-col gap-4 border-line-strong p-5">
            <div className="flex items-center justify-between gap-2">
              <h3 className="font-header text-[15px] font-bold text-foreground">
                {progress.phase === "finished"
                  ? "Swap complete"
                  : progress.phase === "failed"
                    ? "Swap failed"
                    : "Routed Lightning Swap"}
              </h3>
              <StatusChip
                tone={
                  progress.phase === "finished"
                    ? "success"
                    : progress.phase === "failed"
                      ? "danger"
                      : "primary"
                }
              >
                {progress.phase === "finished"
                  ? "Done"
                  : progress.phase === "failed"
                    ? "Failed"
                    : "In progress"}
              </StatusChip>
            </div>

            <Checklist
              steps={STEPS.map((label, i) => ({
                label,
                state: stepState(i),
                badge:
                  i === 1 && progress.phase === "funding"
                    ? `Waiting for ${progress.minConfirmations} conf`
                    : undefined,
              }))}
            />

            {progress.error && <Notice tone="danger">{progress.error}</Notice>}

            {(progress.fundingOutpoint || progress.claimTxid) && (
              <div className="flex flex-col gap-2.5 rounded-control border border-line bg-surface-raised px-3.5 py-3 text-[11.5px]">
                {progress.fundingOutpoint && (
                  <div className="flex items-center justify-between gap-2">
                    <span className="shrink-0 text-subtle">Funding HTLC</span>
                    <span className="flex min-w-0 items-center gap-1.5">
                      <Identifier
                        value={`${progress.fundingOutpoint.slice(0, 8)}…${progress.fundingOutpoint.slice(-6)}`}
                        className="whitespace-nowrap text-muted"
                      />
                      <CopyButton text={progress.fundingOutpoint} title="Copy funding outpoint" />
                    </span>
                  </div>
                )}
                {progress.claimTxid && (
                  <div className="flex items-center justify-between gap-2">
                    <span className="shrink-0 text-subtle">Claim tx</span>
                    <span className="flex min-w-0 items-center gap-1.5">
                      <Identifier
                        value={`${progress.claimTxid.slice(0, 8)}…${progress.claimTxid.slice(-6)}`}
                        className="whitespace-nowrap text-success"
                      />
                      <CopyButton text={progress.claimTxid} title="Copy claim txid" />
                    </span>
                  </div>
                )}
              </div>
            )}

            {!running && (
              <div className="mt-auto flex gap-2 pt-2">
                <Button variant="secondary" className="flex-1" onClick={() => void resetProgress()}>
                  Back to Swap
                </Button>
                {progress.phase === "finished" && progress.swapId && (
                  <Button
                    className="flex-1"
                    onClick={() =>
                      navigate(`/swap/reports/lightning/${encodeURIComponent(progress.swapId!)}`)
                    }
                  >
                    View Report
                  </Button>
                )}
              </div>
            )}
          </Card>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1fr)_340px]">
          <Card className="flex flex-col gap-5 border-line-strong p-6">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <span className="flex h-[30px] w-[30px] items-center justify-center rounded-full border border-primary/40 bg-primary/[0.08] text-primary">
                  <Zap size={15} strokeWidth={2} />
                </span>
                <div>
                  <h2 className="font-header text-[15px] font-bold text-foreground">
                    Routed Lightning Swap
                  </h2>
                  <p className="text-[11.5px] text-subtle">
                    On-chain → Lightning → On-chain through two routers. No Lightning node required.
                  </p>
                </div>
              </div>
              <Button size="sm" variant="secondary" loading={syncingOffers} onClick={() => void refreshOffers()}>
                <RefreshCw size={13} />
                Refresh
              </Button>
            </div>

            <TextField
              label="Swap amount before mining fees (sats)"
              inputMode="numeric"
              placeholder="0"
              value={amountInput}
              onChange={(e) => setAmountInput(e.target.value)}
              hint={`Spendable: ${formatNumber(spendable)} sats · router fees are added on top`}
            />

            <div className="flex flex-col gap-3 border-t border-dashed border-line pt-4">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[12.5px] font-medium text-muted">Route (2 routers)</span>
                <span className="font-mono text-[10.5px] uppercase tracking-[0.14em] text-subtle">
                  {swapInCount} in · {swapOutCount} out online
                </span>
              </div>
              <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                <LiveRouterPicker
                  label="Hop 1 (On-chain → LN)"
                  direction="in"
                  amountSats={middleAmount}
                  options={offers}
                  confirmations={Number(minConfirms)}
                  selectedAddress={firstSelected}
                  resolved={resolvedHop1}
                  excludeAddress={resolvedHop2?.address ?? secondSelected}
                  onSelect={setFirstSelected}
                />
                <LiveRouterPicker
                  label="Hop 2 (LN → On-chain)"
                  direction="out"
                  amountSats={amount}
                  options={offers}
                  confirmations={Number(minConfirms)}
                  selectedAddress={secondSelected}
                  resolved={resolvedHop2}
                  excludeAddress={firstSelected}
                  onSelect={setSecondSelected}
                />
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-dashed border-line pt-4">
              <div>
                <span className="text-[12.5px] font-medium text-muted">HTLC confirmations</span>
                <p className="text-[11px] text-subtle">
                  Minimum funding confirmations. Hop 2 also waits for at least 6 confirmations before claim authorization.
                </p>
              </div>
              <SegmentedToggle
                groupId="ln-swap-confirms"
                value={minConfirms}
                onChange={setMinConfirms}
                options={CONFIRM_OPTIONS.map((n) => ({ value: n, label: `${n} conf` }))}
              />
            </div>

            {problem && (
              <p className="rounded-control border border-warning/35 bg-warning/[0.08] px-3.5 py-2.5 text-[12px] text-warning">
                {problem}
              </p>
            )}

            <Button size="md" disabled={!bothReady || !!problem || recovering} loading={starting} onClick={() => void start()}>
              Start Lightning swap
            </Button>
          </Card>

          <div className="flex flex-col gap-4">
            <Card className="border-line-strong p-5">
              <span className="font-mono text-[10.5px] uppercase tracking-[0.18em] text-subtle">
                Swappable balance
              </span>
              <strong className="mt-2 block text-[26px] font-bold leading-none text-primary">
                <BalanceAmount sats={spendable} />
              </strong>
            </Card>

            <Card className="flex h-fit flex-col gap-3 border-line-strong p-5">
              <h3 className="font-header text-[14px] font-bold text-foreground">Swap Summary</h3>
              <div className="flex flex-col gap-1.5 text-[12px]">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <span className="text-subtle">Hop 1 fee</span>
                  <SatsAmount sats={hop1Fee} className="font-semibold text-foreground" />
                </div>
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <span className="text-subtle">Hop 2 fee</span>
                  <SatsAmount sats={hop2Fee} className="font-semibold text-foreground" />
                </div>
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <span className="text-subtle">Total committed</span>
                  <SatsAmount sats={bothReady ? totalCommitted : 0} className="font-semibold text-foreground" />
                </div>
              </div>
              <AmountTile label="Before claim mining fee">
                <SatsAmount sats={bothReady ? amount : 0} className="text-success" />
              </AmountTile>
            </Card>

            <Card className="flex flex-col gap-3 border-line-strong p-5">
              <div className="flex items-center justify-between gap-2">
                <h3 className="font-header text-[14px] font-bold text-foreground">Swap reports</h3>
                <Link
                  to="/swap/reports?mode=lightning"
                  className="font-mono text-[11px] text-primary hover:underline"
                >
                  See all &gt;
                </Link>
              </div>
              {reportsError ? (
                <p className="text-[12px] text-warning">Could not read Lightning reports.</p>
              ) : reports.length === 0 ? (
                <p className="text-[12px] text-subtle">No Lightning swaps yet.</p>
              ) : (
                <div className="flex flex-col divide-y divide-line">
                  {reports.slice(0, 3).map((rep) => (
                    <Link
                      key={rep.swapId}
                      to={`/swap/reports/lightning/${encodeURIComponent(rep.swapId)}`}
                      className="flex items-center justify-between gap-2 py-2.5 text-left transition-colors hover:text-primary"
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <FileText size={13} className="flex-none text-subtle" />
                        <span className="truncate font-mono text-[11.5px] text-foreground">
                          {labelFor(rep.firstRouter)} → {labelFor(rep.secondRouter)}
                        </span>
                      </span>
                      <SatsAmount sats={rep.receivedSats} className="text-[12px] font-semibold text-success" />
                    </Link>
                  ))}
                </div>
              )}
            </Card>
          </div>
        </div>
      )}
    </div>
  );
}
