"use client";

import { useAccount, useConnect, useDisconnect } from "wagmi";
import { COLORS, FONT_MONO } from "@/lib/theme";
import { useToast } from "@/lib/toast";

function short(addr: string) {
  return `${addr.slice(0, 6)}…${addr.slice(-4)}`;
}

/**
 * The header wallet control. Two states from the AuthorityOS design: a green
 * "connected" chip showing the address (click to disconnect), or the purple
 * gradient "Connect Wallet" call-to-action. Wired to the real injected
 * (MetaMask) connector via wagmi.
 */
export function ConnectWallet() {
  const { address, isConnected } = useAccount();
  const { connect, connectors, isPending } = useConnect();
  const { disconnect } = useDisconnect();
  const { toast } = useToast();

  if (isConnected && address) {
    return (
      <button
        onClick={() => {
          disconnect();
          toast("Wallet disconnected");
        }}
        title="Disconnect"
        style={{
          display: "flex",
          alignItems: "center",
          gap: 8,
          padding: "7px 13px",
          borderRadius: 10,
          cursor: "pointer",
          background: "rgba(52,230,160,.08)",
          border: "1px solid rgba(52,230,160,.32)",
          color: "#9af0cf",
          fontFamily: FONT_MONO,
          fontSize: 12,
          fontWeight: 600,
        }}
      >
        <span
          style={{
            width: 7,
            height: 7,
            borderRadius: "50%",
            background: COLORS.active,
          }}
        />
        {short(address)}
      </button>
    );
  }

  const injected = connectors[0];
  return (
    <button
      onClick={() => {
        if (!injected) return;
        connect(
          { connector: injected },
          {
            onSuccess: (data) =>
              toast("Wallet connected", short(data.accounts[0] ?? "")),
          },
        );
      }}
      disabled={!injected || isPending}
      style={{
        padding: "8px 16px",
        borderRadius: 10,
        cursor: injected && !isPending ? "pointer" : "not-allowed",
        background: "linear-gradient(180deg,#a99bff,#8b7cff)",
        border: "1px solid rgba(155,140,255,.5)",
        color: "#0a0c16",
        fontSize: 13,
        fontWeight: 700,
        boxShadow: "0 4px 18px rgba(139,124,255,.35)",
        opacity: !injected || isPending ? 0.6 : 1,
      }}
    >
      {isPending ? "Connecting…" : "Connect Wallet"}
    </button>
  );
}
