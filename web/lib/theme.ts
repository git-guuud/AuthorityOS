/**
 * AuthorityOS visual palette — the single source of truth for the colors used
 * across the reskinned UI. Ported verbatim from the AuthorityOS.dc.html design
 * so the inline-styled chrome, the SVG authority graph, and the ledger all read
 * from the same hexes. Kept dependency-free so both client components and the
 * SVG renderer can import it.
 */
export const COLORS = {
  /** Authority / delegation accent (ERC-7715/7710 edges, manager). */
  auth: "#9b8cff",
  authSoft: "#b9aeff",
  /** Spend / payment accent (x402 settles, specialist agents). */
  spend: "#34d2e8",
  spendSoft: "#7fe6f5",
  /** Blocked by caveat / revoked authority. */
  blocked: "#ff5d73",
  /** Active / success (live agent, settled total, connection live). */
  active: "#34e6a0",
  /** Text tiers. */
  txt: "#e8ecf6",
  dim: "#9aa3b8",
  faint: "#5c647a",
} as const;

/**
 * Mono + display font stacks. The faces are loaded by next/font in the root
 * layout and exposed as CSS variables, so these read from those variables with
 * a sensible system fallback.
 */
export const FONT_DISPLAY = "var(--font-grotesk), system-ui, sans-serif";
export const FONT_MONO = "var(--font-mono), monospace";

/** Glassmorphism panel surface used by every card/region in the design. */
export const PANEL_BG =
  "linear-gradient(180deg, rgba(255,255,255,.05), rgba(255,255,255,.02))";
export const PANEL_BORDER = "1px solid rgba(255,255,255,.08)";
