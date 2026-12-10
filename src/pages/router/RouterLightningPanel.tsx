import { ArrowDownLeft, ArrowUpRight, ChevronDown, Cpu, Plus, RefreshCw, Zap } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  closeRouterChannel,
  fundRouterNode,
  getRouterLightning,
  openRouterChannel,
  sweepRouterNode,
} from "../../api/commands";
import type { RouterChannel, RouterLightning } from "../../api/types";
import {
  BalanceAmount,
  Card,
  CopyButton,
  EmptyState,
  Modal,
  Notice,
  SatsAmount,
  StatusChip,
} from "../../components/ui/display";
import { Button, FeeRateField, SegmentedToggle, TextField } from "../../components/ui/inputs";
import { chosenFeeRate, type FeeChoice, useFeeEstimate } from "../../lib/fee-rate";
import { KNOWN_PEERS } from "../../lib/lightning-preview";
import { formatNumber } from "../../lib/wallet-format";
import { useToastStore } from "../../store/toast";

const LABEL = "font-mono text-[10.5px] uppercase tracking-[0.18em] text-subtle";
const PEER_URI = /^(0[23][0-9a-f]{64})@[^\s@]+:\d{1,5}$/i;
const REFRESH_MS = 15_000;

const short = (value: string) => (value.length > 18 ? `${value.slice(0, 8)}…${value.slice(-8)}` : value);
const sats = (input: string) => Math.floor(Number(input.replace(/\D/g, ""))) || 0;

function ChannelState({ channel }: { channel: RouterChannel }) {
  if (channel.state === "ready") return <StatusChip tone="success">Ready</StatusChip>;
  if (channel.state === "closed") return <StatusChip tone="subtle">Closed</StatusChip>;
  if (channel.state === "open_failed") return <StatusChip tone="danger">Failed</StatusChip>;
  const conf = channel.confirmations !== null ? ` · ${channel.confirmations} conf` : "";
  return <StatusChip tone="warning">Pending{conf}</StatusChip>;
}

function LiquidityBar({
  outbound,
  inbound,
  pending = false,
}: {
  outbound: number;
  inbound: number;
  pending?: boolean;
}) {
  const total = outbound + inbound;
  const sendShare = total > 0 ? (outbound / total) * 100 : 0;
  return (
    <div className="min-w-45">
      <div className="h-1.5 overflow-hidden rounded-pill bg-line-strong">
        {pending ? (
          <div className="h-full w-full bg-[repeating-linear-gradient(135deg,var(--color-primary)_0_6px,transparent_6px_12px)] opacity-60" />
        ) : (
          <div className="h-full bg-primary" style={{ width: `${sendShare}%` }} />
        )}
      </div>
      <div className="mt-1.5 flex justify-between gap-3 font-mono text-[10px] text-subtle">
        <span>
          {pending ? "Pending" : "Can send"} <SatsAmount sats={outbound} className="text-primary" />
        </span>
        <span>
          Can receive <SatsAmount sats={inbound} className="text-muted" />
        </span>
      </div>
    </div>
  );
}

/** Writes into the peer field rather than replacing it, so a pasted URI is never second-class. */
function PeerPicker({ value, onPick }: { value: string; onPick: (uri: string) => void }) {
  const [open, setOpen] = useState(false);
  const selected = KNOWN_PEERS.find((p) => p.uri === value.trim());
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-[12.5px] font-medium text-muted">Peer</span>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex h-10 items-center justify-between gap-3 rounded-control border border-line bg-surface-raised px-3 text-left text-[13px] outline-none focus-visible:shadow-ring"
      >
        <span className={selected ? "text-foreground" : "text-subtle"}>
          {selected?.alias ?? "Pick a well-known node, or paste one below"}
        </span>
        <ChevronDown
          size={15}
          strokeWidth={2}
          className={`flex-none text-subtle transition-transform ${open ? "rotate-180" : ""}`}
        />
      </button>
      {open && (
        <div className="flex max-h-56 flex-col overflow-y-auto rounded-control border border-line-strong bg-surface-raised">
          {KNOWN_PEERS.map((peer) => (
            <button
              key={peer.uri}
              type="button"
              onClick={() => {
                onPick(peer.uri);
                setOpen(false);
              }}
              className={`flex flex-col gap-0.5 px-3.5 py-2 text-left outline-none hover:bg-[var(--color-hover)] focus-visible:bg-[var(--color-hover)] ${
                peer.uri === selected?.uri ? "bg-[var(--color-hover)]" : ""
              }`}
            >
              <span className="font-mono text-[12.5px] text-foreground">{peer.alias}</span>
              <span className="font-mono text-[10.5px] text-subtle">{short(peer.uri.split("@")[0])}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function OpenChannelModal({
  routerId,
  nodeWallet,
  onClose,
  onFund,
  onOpened,
}: {
  routerId: string;
  nodeWallet: number;
  onClose: () => void;
  onFund: (prefill: number) => void;
  onOpened: () => void;
}) {
  const pushToast = useToastStore((s) => s.push);
  const pushFailure = useToastStore((s) => s.pushFailure);
  const [peer, setPeer] = useState("");
  const [amountInput, setAmountInput] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const amount = sats(amountInput);
  const trimmed = peer.trim();
  const peerError = trimmed && !PEER_URI.test(trimmed) ? "Enter pubkey@host:port." : undefined;
  const shortage = amount > nodeWallet ? amount - nodeWallet : 0;
  const valid = PEER_URI.test(trimmed) && amount > 0 && shortage === 0;

  async function submit() {
    if (!valid || submitting) return;
    setSubmitting(true);
    try {
      await openRouterChannel(routerId, trimmed, amount);
      pushToast("success", "Channel opening. It becomes usable once its funding transaction confirms.");
      onOpened();
      onClose();
    } catch (e) {
      pushFailure(e, "Could not open channel.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Modal title="Open channel" onClose={onClose}>
      <div className="flex flex-col gap-4">
        <PeerPicker value={peer} onPick={setPeer} />
        <TextField
          label="Node URI"
          placeholder="02…@host:9735"
          value={peer}
          onChange={(e) => setPeer(e.target.value)}
          error={peerError}
          hint="Paste pubkey@host:port of any Lightning node"
        />
        <TextField
          label="Amount (sats)"
          inputMode="numeric"
          placeholder="0"
          value={amountInput}
          onChange={(e) => setAmountInput(e.target.value.replace(/[^\d,_\s]/g, ""))}
          hint={`Node wallet: ${formatNumber(nodeWallet)} sats available`}
        />
        {shortage > 0 && (
          <Notice tone="warning">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span>Node wallet needs {formatNumber(shortage)} more sats.</span>
              <Button size="sm" variant="secondary" onClick={() => onFund(shortage)}>
                Fund from router wallet
              </Button>
            </div>
          </Notice>
        )}
        <div className="flex justify-end gap-2 border-t border-line pt-4">
          <Button variant="secondary" onClick={onClose} disabled={submitting}>
            Cancel
          </Button>
          <Button disabled={!valid} loading={submitting} onClick={() => void submit()}>
            Open channel
          </Button>
        </div>
      </div>
    </Modal>
  );
}

function CloseChannelModal({
  routerId,
  channel,
  onClose,
  onClosed,
}: {
  routerId: string;
  channel: RouterChannel;
  onClose: () => void;
  onClosed: () => void;
}) {
  const pushToast = useToastStore((s) => s.push);
  const pushFailure = useToastStore((s) => s.pushFailure);
  const [kind, setKind] = useState<"coop" | "force">("coop");
  const [submitting, setSubmitting] = useState(false);

  async function submit() {
    if (submitting) return;
    setSubmitting(true);
    try {
      await closeRouterChannel(routerId, channel.userChannelId, channel.counterparty, kind === "force");
      pushToast(
        "success",
        kind === "force"
          ? "Force close broadcast. Funds land in the node wallet after the channel delay."
          : "Channel closing. Funds land in the node wallet once confirmed.",
      );
      onClosed();
      onClose();
    } catch (e) {
      pushFailure(e, "Could not close channel.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Modal title="Close channel" onClose={onClose}>
      <div className="flex flex-col gap-4">
        <div className="flex flex-col gap-1.5 rounded-control border border-line bg-surface-raised px-3.5 py-3 text-[12px]">
          <div className="flex justify-between gap-3">
            <span className="text-subtle">Peer</span>
            <span className="font-mono text-foreground">{short(channel.counterparty)}</span>
          </div>
          <div className="flex justify-between gap-3">
            <span className="text-subtle">Capacity</span>
            <SatsAmount sats={channel.capacity} className="text-foreground" />
          </div>
          <div className="flex justify-between gap-3">
            <span className="text-subtle">Your balance</span>
            <SatsAmount sats={channel.outbound} className="text-primary" />
          </div>
        </div>
        <div className="flex items-center justify-between gap-3">
          <span className="text-[12.5px] font-medium text-muted">Close type</span>
          <SegmentedToggle
            groupId="ln-close-kind"
            value={kind}
            onChange={setKind}
            options={[
              { value: "coop", label: "Cooperative" },
              { value: "force", label: "Force close" },
            ]}
          />
        </div>
        {kind === "force" ? (
          <Notice tone="warning">
            Your balance stays locked for the channel&apos;s delay (often about two weeks) and fees are higher.
          </Notice>
        ) : (
          <p className="text-[12px] text-subtle">
            Funds land in the node wallet once confirmed. Use &ldquo;Move to router wallet&rdquo; to sweep them back.
          </p>
        )}
        <div className="flex justify-end gap-2 border-t border-line pt-4">
          <Button variant="secondary" onClick={onClose} disabled={submitting}>
            Cancel
          </Button>
          <Button
            className={kind === "force" ? "bg-danger text-white hover:bg-danger/90" : undefined}
            loading={submitting}
            onClick={() => void submit()}
          >
            {kind === "force" ? "Force close" : "Close channel"}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

function NodeFundsModal({
  routerId,
  direction,
  nodeWallet,
  initialAmount,
  onClose,
  onDone,
}: {
  routerId: string;
  direction: "fund" | "sweep";
  nodeWallet: number;
  initialAmount?: number;
  onClose: () => void;
  onDone: () => void;
}) {
  const pushToast = useToastStore((s) => s.push);
  const pushFailure = useToastStore((s) => s.pushFailure);
  const { fees, failed: feesFailed, retry: loadFees } = useFeeEstimate();
  const [feeKey, setFeeKey] = useState<FeeChoice>("fast");
  const [customFeeRate, setCustomFeeRate] = useState("");
  const [amountInput, setAmountInput] = useState(initialAmount ? String(initialAmount) : "");
  const [sweepAll, setSweepAll] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const amount = sats(amountInput);
  const feeRate = chosenFeeRate(fees, feeKey, customFeeRate);
  const valid =
    direction === "fund"
      ? amount > 0 && feeRate > 0
      : (sweepAll ? nodeWallet > 0 : amount > 0 && amount <= nodeWallet) && feeRate > 0;

  async function submit() {
    if (!valid || submitting) return;
    setSubmitting(true);
    try {
      if (direction === "fund") {
        await fundRouterNode(routerId, amount, feeRate);
        pushToast("success", `Sent ${formatNumber(amount)} sats to the node wallet.`);
      } else {
        await sweepRouterNode(routerId, sweepAll ? null : amount, Math.max(1, Math.round(feeRate)));
        pushToast(
          "success",
          sweepAll
            ? "Sweeping all spendable funds to the router wallet."
            : `Sent ${formatNumber(amount)} sats to the router wallet.`,
        );
      }
      onDone();
      onClose();
    } catch (e) {
      pushFailure(e, direction === "fund" ? "Could not fund node wallet." : "Could not sweep node wallet.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Modal
      title={direction === "fund" ? "Fund from router wallet" : "Move to router wallet"}
      onClose={onClose}
    >
      <div className="flex flex-col gap-4">
        <div className="flex flex-col gap-1.5">
          <TextField
            label="Amount (sats)"
            inputMode="numeric"
            placeholder={sweepAll ? "All spendable" : "0"}
            value={sweepAll ? "" : amountInput}
            disabled={sweepAll}
            onChange={(e) => setAmountInput(e.target.value.replace(/[^\d,_\s]/g, ""))}
            hint={
              direction === "fund"
                ? "Sends on-chain from this router's wallet to its Lightning node wallet."
                : `Node wallet: ${formatNumber(nodeWallet)} sats spendable`
            }
          />
          {direction === "sweep" && (
            <button
              type="button"
              onClick={() => setSweepAll((v) => !v)}
              className="w-fit font-mono text-[11px] text-primary hover:underline"
            >
              {sweepAll ? "Enter specific amount" : "Max (send all spendable)"}
            </button>
          )}
        </div>
        <FeeRateField
          fees={fees}
          failed={feesFailed}
          onRetry={loadFees}
          choice={feeKey}
          onChoice={setFeeKey}
          custom={customFeeRate}
          onCustom={setCustomFeeRate}
        />
        <div className="flex justify-end gap-2 border-t border-line pt-4">
          <Button variant="secondary" onClick={onClose} disabled={submitting}>
            Cancel
          </Button>
          <Button disabled={!valid} loading={submitting} onClick={() => void submit()}>
            {direction === "fund" ? "Send to node" : "Move to router wallet"}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

export function RouterLightningPanel({
  routerId,
  running,
  onOpenSettings,
}: {
  routerId: string;
  running: boolean;
  onOpenSettings: () => void;
}) {
  const [data, setData] = useState<RouterLightning | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [openModal, setOpenModal] = useState(false);
  const [closing, setClosing] = useState<RouterChannel | null>(null);
  const [fundsModal, setFundsModal] = useState<{ direction: "fund" | "sweep"; initial?: number } | null>(null);
  const inFlight = useRef(false);
  const queued = useRef(false);

  const load = useCallback(async () => {
    if (!running) {
      setData(null);
      setError(null);
      return;
    }
    if (inFlight.current) {
      queued.current = true;
      return;
    }
    inFlight.current = true;
    setLoading(true);
    try {
      const next = await getRouterLightning(routerId);
      setData(next);
      setError(null);
    } catch (e) {
      setError((e as { message?: string })?.message ?? "Could not reach the Lightning node.");
    } finally {
      inFlight.current = false;
      setLoading(false);
      if (queued.current) {
        queued.current = false;
        void load();
      }
    }
  }, [routerId, running]);

  useEffect(() => {
    void load();
    if (!running) return;
    const id = setInterval(() => void load(), REFRESH_MS);
    return () => clearInterval(id);
  }, [load, running]);

  if (!running) {
    return (
      <Notice tone="primary">
        Start the router to reach its Lightning node.
      </Notice>
    );
  }

  if (loading && !data) {
    return (
      <Card className="border-line-strong p-6 text-[13px] text-muted">
        Loading Lightning node status…
      </Card>
    );
  }

  if (error && !data) {
    return (
      <Notice tone="warning">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <span>{error}</span>
          <Button size="sm" variant="secondary" onClick={() => void load()}>
            Retry
          </Button>
        </div>
      </Notice>
    );
  }

  if (!data || !data.configured) {
    return (
      <Card className="flex flex-col gap-4 border-line-strong p-6">
        <div className="flex items-center gap-2.5">
          <span className="flex h-[32px] w-[32px] items-center justify-center rounded-full border border-primary/40 bg-primary/[0.08] text-primary">
            <Zap size={16} strokeWidth={2} />
          </span>
          <div>
            <h2 className="font-header text-[16px] font-bold text-foreground">Lightning</h2>
            <p className="text-[12.5px] text-muted">
              Serve Lightning swaps directly from this router&apos;s channels.
            </p>
          </div>
        </div>
        <p className="text-[12.5px] leading-5 text-subtle">
          Point this router at your running Lightning node in Settings → Lightning node, then restart the router.
        </p>
        <div>
          <Button size="sm" onClick={onOpenSettings}>
            Configure Lightning node
          </Button>
        </div>
      </Card>
    );
  }

  if (!data.connected || !data.node || !data.balances) {
    return (
      <Notice tone="warning">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <span>
            This router could not reach its Lightning node. Check the server address and key paths in Settings and the router logs, then restart the router.
          </span>
          <Button size="sm" variant="secondary" onClick={onOpenSettings}>
            Open Settings
          </Button>
        </div>
      </Notice>
    );
  }

  const totalBalance = data.balances.nodeOnchainSpendable + data.balances.lightningTotal;
  const totalLiquidity = data.canSend + data.canReceive;
  const outboundShare = totalLiquidity > 0 ? Math.round((data.canSend / totalLiquidity) * 100) : 0;
  const readyChannels = data.channels.filter((ch) => ch.state === "ready").length;

  return (
    <div className="flex flex-col gap-4">
      {error && (
        <Notice tone="warning">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <span>Showing last known state — {error}</span>
            <Button size="sm" variant="secondary" onClick={() => void load()}>
              Retry
            </Button>
          </div>
        </Notice>
      )}

      <div className="grid grid-cols-[1.45fr_repeat(2,1fr)] gap-4 max-[1000px]:grid-cols-2 max-[680px]:grid-cols-1">
        <Card className="row-span-2 flex flex-col justify-between border-primary/30 p-6 shadow-[inset_0_1px_0_rgba(255,255,255,0.12),0_18px_55px_-38px_color-mix(in_oklab,var(--color-primary)_65%,transparent)] max-[1000px]:col-span-2 max-[680px]:col-span-1">
          <div>
            <div className="flex items-center justify-between">
              <span className={LABEL}>Total Lightning balance</span>
              <span className="grid h-8 w-8 place-items-center rounded-control border border-primary/25 bg-primary/10 text-primary">
                <Zap size={15} />
              </span>
            </div>
            <strong className="mt-4 block text-[38px] font-bold leading-none text-primary">
              <BalanceAmount sats={totalBalance} size="hero" />
            </strong>
            <p className="mt-2 text-[12px] text-muted">
              Node wallet + {data.channels.length} {data.channels.length === 1 ? "channel" : "channels"}
            </p>
            <div
              className="mt-5 grid grid-cols-2 overflow-hidden rounded-control border border-line bg-line
                [&>*]:bg-surface/75 [&>*]:p-3 [&>*:nth-child(odd)]:mr-px [&>*:nth-child(-n+2)]:mb-px"
            >
              <span className="text-[11px] text-muted">
                Node wallet
                <strong className="mt-1 block text-[16px] font-semibold leading-none text-foreground">
                  <BalanceAmount sats={data.balances.nodeOnchainSpendable} />
                </strong>
              </span>
              <span className="text-[11px] text-muted">
                Lightning balance
                <strong className="mt-1 block text-[16px] font-semibold leading-none text-primary">
                  <BalanceAmount sats={data.balances.lightningTotal} />
                </strong>
              </span>
              <span className="text-[11px] text-muted">
                Can send
                <strong className="mt-1 block text-[16px] font-semibold leading-none text-success">
                  <BalanceAmount sats={data.canSend} />
                </strong>
              </span>
              <span className="text-[11px] text-muted">
                Can receive
                <strong className="mt-1 block text-[16px] font-semibold leading-none text-foreground">
                  <BalanceAmount sats={data.canReceive} />
                </strong>
              </span>
            </div>
          </div>

          <div className="mt-5 flex flex-wrap gap-2 border-t border-line pt-4">
            <Button size="sm" variant="secondary" onClick={() => setFundsModal({ direction: "fund" })}>
              Fund from router wallet
            </Button>
            <Button
              size="sm"
              variant="secondary"
              disabled={data.balances.nodeOnchainSpendable === 0}
              onClick={() => setFundsModal({ direction: "sweep" })}
            >
              Move to router wallet
            </Button>
          </div>
        </Card>

        <Card className="flex flex-col justify-between border-line-strong p-5 transition-colors duration-200 hover:border-primary/30">
          <div className="absolute inset-x-5 top-0 h-px bg-primary opacity-55" />
          <div className="flex items-center justify-between gap-2">
            <span className={LABEL}>Node ID</span>
            <div className="flex items-center gap-1.5">
              <CopyButton text={data.node.nodeId} title="Copy node ID" />
              <button
                type="button"
                onClick={() => void load()}
                disabled={loading}
                aria-label="Refresh Lightning node"
                className="grid h-7 w-7 place-items-center rounded-control border border-line text-subtle hover:text-foreground disabled:opacity-40"
              >
                <RefreshCw size={13} className={loading ? "animate-spin" : ""} />
              </button>
            </div>
          </div>
          <div className="mt-3 flex items-center gap-2">
            <Cpu size={14} className="flex-none text-primary" />
            <span className="truncate font-mono text-[14px] font-semibold text-foreground">
              {short(data.node.nodeId)}
            </span>
          </div>
          <div className="mt-3 flex items-center justify-between gap-2">
            <StatusChip tone="success">Block {formatNumber(data.node.blockHeight)}</StatusChip>
            <span className="font-mono text-[11px] text-subtle">Synced</span>
          </div>
        </Card>

        <Card className="flex flex-col justify-between border-line-strong p-5 transition-colors duration-200 hover:border-primary/30">
          <div className="absolute inset-x-5 top-0 h-px bg-success opacity-55" />
          <div className="flex items-center justify-between gap-2">
            <span className={LABEL}>Liquidity</span>
            <span className="font-mono text-[11px] text-subtle">
              {totalLiquidity > 0 ? `${outboundShare}% outbound` : "No usable"}
            </span>
          </div>
          <div className="mt-3">
            <div className="h-2 overflow-hidden rounded-pill bg-line-strong">
              <div
                className="h-full bg-primary transition-[width] duration-300"
                style={{ width: `${outboundShare}%` }}
              />
            </div>
            <div className="mt-2 flex justify-between gap-2 font-mono text-[11px] text-subtle">
              <span>
                Out <SatsAmount sats={data.canSend} className="text-primary" />
              </span>
              <span>
                In <SatsAmount sats={data.canReceive} className="text-muted" />
              </span>
            </div>
          </div>
          <p className="mt-2.5 text-[11.5px] text-muted">
            {readyChannels} ready of {data.channels.length} {data.channels.length === 1 ? "channel" : "channels"}
          </p>
        </Card>

        <Card className="flex flex-col justify-between border-line-strong p-5 transition-colors duration-200 hover:border-primary/30">
          <div className="absolute inset-x-5 top-0 h-px bg-primary opacity-55" />
          <div className="flex items-center justify-between gap-2">
            <span className={LABEL}>Swap-in</span>
            <StatusChip tone={data.canSend > 0 ? "primary" : "subtle"}>
              {data.canSend > 0 ? "Active" : "Idle"}
            </StatusChip>
          </div>
          <strong className="mt-3 flex items-center gap-1.5 text-[22px] font-bold leading-none text-primary">
            <ArrowUpRight size={16} className="flex-none" />
            <BalanceAmount sats={data.canSend} />
          </strong>
          <p className="mt-2.5 text-[11.5px] text-muted">Outbound capacity available for swaps</p>
        </Card>

        <Card className="flex flex-col justify-between border-line-strong p-5 transition-colors duration-200 hover:border-primary/30">
          <div className="absolute inset-x-5 top-0 h-px bg-warning opacity-55" />
          <div className="flex items-center justify-between gap-2">
            <span className={LABEL}>Swap-out</span>
            <StatusChip tone="subtle">Paused</StatusChip>
          </div>
          <strong className="mt-3 flex items-center gap-1.5 text-[22px] font-bold leading-none text-muted">
            <ArrowDownLeft size={16} className="flex-none" />
            <BalanceAmount sats={data.canReceive} />
          </strong>
          <p className="mt-2.5 text-[11.5px] text-muted">Paused by the swap protocol for now</p>
        </Card>
      </div>

      <Card className="border-line-strong">
        <header className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-5 py-4">
          <div className="flex items-baseline gap-3">
            <h3 className="font-header text-[15px] font-bold text-foreground">Channels</h3>
            <span className={LABEL}>{data.channels.length}</span>
          </div>
          <Button size="sm" onClick={() => setOpenModal(true)}>
            <Plus size={14} strokeWidth={2.2} />
            Open channel
          </Button>
        </header>
        {data.channels.length === 0 ? (
          <div className="p-6">
            <EmptyState
              title="No channels yet"
              description="Fund the node wallet and open a channel to start serving Lightning swaps."
            />
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left">
              <thead>
                <tr className="border-b border-line font-mono text-[10px] uppercase tracking-[0.16em] text-subtle">
                  <th className="px-5 py-3 font-medium">Peer</th>
                  <th className="px-4 py-3 text-right font-medium">Capacity</th>
                  <th className="px-4 py-3 font-medium">Liquidity</th>
                  <th className="px-4 py-3 font-medium">State</th>
                  <th className="px-5 py-3 text-right font-medium" />
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {data.channels.map((ch) => (
                  <tr key={ch.userChannelId} className="transition-colors hover:bg-[var(--color-hover)]">
                    <td className="px-5 py-3.5">
                      <span className="font-mono text-[12px] text-foreground">{short(ch.counterparty)}</span>
                    </td>
                    <td className="px-4 py-3.5 text-right">
                      <SatsAmount sats={ch.capacity} className="text-[12.5px] font-semibold text-foreground" />
                    </td>
                    <td className="px-4 py-3.5">
                      <LiquidityBar
                        outbound={ch.outbound}
                        inbound={ch.inbound}
                        pending={ch.state === "pending"}
                      />
                    </td>
                    <td className="px-4 py-3.5">
                      <ChannelState channel={ch} />
                    </td>
                    <td className="px-5 py-3.5 text-right">
                      {ch.state !== "closed" && ch.state !== "open_failed" && (
                        <Button size="sm" variant="secondary" onClick={() => setClosing(ch)}>
                          Close
                        </Button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {data.swaps.length > 0 && (
        <Card className="border-line-strong">
          <header className="flex items-baseline gap-3 border-b border-line px-5 py-3.5">
            <h3 className="font-header text-[14px] font-bold text-foreground">In-flight Lightning swaps</h3>
            <span className={LABEL}>{data.swaps.length}</span>
          </header>
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left">
              <thead>
                <tr className="border-b border-line font-mono text-[10px] uppercase tracking-[0.16em] text-subtle">
                  <th className="px-5 py-3 font-medium">Direction</th>
                  <th className="px-4 py-3 font-medium">Swap ID</th>
                  <th className="px-4 py-3 font-medium">Phase</th>
                  <th className="px-4 py-3 text-right font-medium">Amount</th>
                  <th className="px-5 py-3 text-right font-medium">Fee</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {data.swaps.map((sw) => (
                  <tr key={sw.id} className="transition-colors hover:bg-[var(--color-hover)]">
                    <td className="px-5 py-3">
                      <StatusChip tone={sw.direction === "in" ? "primary" : "subtle"}>
                        {sw.direction === "in" ? "Swap-in" : "Swap-out"}
                      </StatusChip>
                    </td>
                    <td className="px-4 py-3 font-mono text-[12px] text-muted">{short(sw.id)}</td>
                    <td className="px-4 py-3 text-[12px] text-subtle">{sw.phase}</td>
                    <td className="px-4 py-3 text-right">
                      <SatsAmount sats={sw.amount} className="text-[12.5px] font-semibold text-foreground" />
                    </td>
                    <td className="px-5 py-3 text-right">
                      <SatsAmount sats={sw.fee} className="font-mono text-[11.5px] text-warning" />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}

      {openModal && (
        <OpenChannelModal
          routerId={routerId}
          nodeWallet={data.balances.nodeOnchainSpendable}
          onClose={() => setOpenModal(false)}
          onFund={(shortage) => {
            setOpenModal(false);
            setFundsModal({ direction: "fund", initial: shortage });
          }}
          onOpened={() => void load()}
        />
      )}
      {closing && (
        <CloseChannelModal
          routerId={routerId}
          channel={closing}
          onClose={() => setClosing(null)}
          onClosed={() => void load()}
        />
      )}
      {fundsModal && (
        <NodeFundsModal
          routerId={routerId}
          direction={fundsModal.direction}
          nodeWallet={data.balances.nodeOnchainSpendable}
          initialAmount={fundsModal.initial}
          onClose={() => setFundsModal(null)}
          onDone={() => void load()}
        />
      )}
    </div>
  );
}
