import type { Config } from "tailwindcss";

export default {
  content: [
    "./app/**/*.{ts,tsx}",
    "./components/**/*.{ts,tsx}",
    "./lib/**/*.{ts,tsx}",
  ],
  theme: {
    extend: {
      colors: {
        // AuthorityOS palette — deep slate canvas, authority accents.
        canvas: "#0b0f1a",
        panel: "#121826",
        edge: "#1f2937",
        authority: "#7c5cff", // delegation accent
        spend: "#f59e0b", // budget spend
        revoke: "#ef4444", // revocation
        active: "#34d399", // active agent
      },
      fontFamily: {
        mono: ["var(--font-mono)", "ui-monospace", "monospace"],
      },
    },
  },
  plugins: [],
} satisfies Config;
