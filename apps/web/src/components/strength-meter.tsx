import { estimateEntropyBits, strengthOf, type Strength } from "@pm/crypto";
import { clsx } from "clsx";

const LEVEL: Record<Strength, { bars: number; color: string; text: string }> = {
  "very weak": { bars: 1, color: "bg-danger", text: "text-danger" },
  weak: { bars: 2, color: "bg-warn", text: "text-warn" },
  fair: { bars: 3, color: "bg-info", text: "text-info" },
  strong: { bars: 4, color: "bg-ok", text: "text-ok" },
  excellent: { bars: 5, color: "bg-ok", text: "text-ok" },
};

/** A guide for a typed or generated password: pool size times length. It cannot see dictionary words, so it is never a guarantee. */
export function StrengthMeter({ password, bits }: { password: string; bits?: number }) {
  if (!password) return null;
  const b = bits ?? estimateEntropyBits(password);
  const s = strengthOf(b);
  const { bars, color, text } = LEVEL[s];
  return (
    <div className="mt-1.5 flex items-center gap-2" aria-live="polite">
      <div className="flex flex-1 gap-1" aria-hidden>
        {[1, 2, 3, 4, 5].map((i) => (
          <span key={i} className={clsx("h-1.5 flex-1 rounded-full transition-colors duration-300", i <= bars ? color : "bg-line")} />
        ))}
      </div>
      <span className={clsx("text-xs font-medium capitalize", text)}>
        {s} · {Math.round(b)} bits
      </span>
    </div>
  );
}
