"use client";

import { useAccount, useConnect, useDisconnect } from "wagmi";

function short(addr: string) {
  return `${addr.slice(0, 6)}…${addr.slice(-4)}`;
}

export function ConnectWallet() {
  const { address, isConnected } = useAccount();
  const { connect, connectors, isPending } = useConnect();
  const { disconnect } = useDisconnect();

  if (isConnected && address) {
    return (
      <div className="flex items-center gap-3">
        <span className="rounded-full bg-active/10 px-3 py-1 text-xs font-mono text-active ring-1 ring-active/30">
          {short(address)}
        </span>
        <button
          onClick={() => disconnect()}
          className="text-xs text-slate-400 hover:text-slate-200"
        >
          Disconnect
        </button>
      </div>
    );
  }

  const injected = connectors[0];
  return (
    <button
      onClick={() => injected && connect({ connector: injected })}
      disabled={!injected || isPending}
      className="rounded-lg bg-authority px-4 py-2 text-sm font-medium text-white shadow-lg shadow-authority/20 transition hover:brightness-110 disabled:opacity-50"
    >
      {isPending ? "Connecting…" : "Connect MetaMask"}
    </button>
  );
}
