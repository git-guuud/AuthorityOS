"use client";

import {
  createContext,
  useCallback,
  useContext,
  useRef,
  useState,
} from "react";
import { COLORS, FONT_MONO } from "./theme";

/**
 * The transient toast used throughout the design — fired on wallet connect, on
 * "copy/download report", and whenever a ledger / graph / history row links out
 * to BaseScan (or explains a mocked / blocked action). One toast at a time;
 * auto-dismisses after 2.4s, matching the AuthorityOS.dc.html behaviour.
 */
interface ToastValue {
  /** Show a toast. `sub` is the smaller mono detail (e.g. a short tx hash). */
  toast: (text: string, sub?: string) => void;
}

const ToastContext = createContext<ToastValue | null>(null);

export function useToast(): ToastValue {
  const ctx = useContext(ToastContext);
  if (!ctx) throw new Error("useToast must be used within <ToastProvider>");
  return ctx;
}

export function ToastProvider({ children }: { children: React.ReactNode }) {
  const [current, setCurrent] = useState<{ text: string; sub: string } | null>(
    null,
  );
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const toast = useCallback((text: string, sub = "") => {
    if (timer.current) clearTimeout(timer.current);
    setCurrent({ text, sub });
    timer.current = setTimeout(() => setCurrent(null), 2400);
  }, []);

  return (
    <ToastContext.Provider value={{ toast }}>
      {children}
      {current && (
        <div
          style={{
            position: "fixed",
            bottom: 22,
            left: "50%",
            transform: "translateX(-50%)",
            zIndex: 50,
            display: "flex",
            alignItems: "center",
            gap: 10,
            padding: "11px 16px",
            borderRadius: 12,
            background: "rgba(11,16,32,.94)",
            border: "1px solid rgba(52,210,232,.35)",
            boxShadow: "0 12px 40px rgba(0,0,0,.5),0 0 22px rgba(52,210,232,.18)",
            backdropFilter: "blur(12px)",
            animation: "toastin .3s ease",
          }}
        >
          <span
            style={{
              width: 8,
              height: 8,
              borderRadius: "50%",
              background: COLORS.spend,
              boxShadow: `0 0 8px ${COLORS.spend}`,
            }}
          />
          <span style={{ fontSize: 12.5, color: "#dbe2f0" }}>{current.text}</span>
          {current.sub && (
            <span
              style={{
                fontSize: 11,
                color: COLORS.spendSoft,
                fontFamily: FONT_MONO,
              }}
            >
              {current.sub}
            </span>
          )}
        </div>
      )}
    </ToastContext.Provider>
  );
}
