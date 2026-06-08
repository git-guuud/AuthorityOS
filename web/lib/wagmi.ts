import { createConfig, http } from "wagmi";
import { baseSepolia } from "wagmi/chains";
import { injected } from "wagmi/connectors";

/**
 * wagmi config. Uses the injected (MetaMask) connector — the root authority in
 * AuthorityOS comes from a MetaMask Smart Account, so injected is the path.
 *
 * TODO(Day 0): confirm baseSepolia is the testnet supported by Smart Accounts +
 * 1Shot + x402 together; swap the chain here if not. See myTasks.md.
 */
export const wagmiConfig = createConfig({
  chains: [baseSepolia],
  connectors: [injected()],
  transports: {
    [baseSepolia.id]: http(process.env.NEXT_PUBLIC_RPC_URL),
  },
  ssr: true,
});

declare module "wagmi" {
  interface Register {
    config: typeof wagmiConfig;
  }
}
