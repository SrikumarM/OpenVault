import type { Config } from "tailwindcss";

const c = (name: string) => `rgb(var(--${name}) / <alpha-value>)`;

export default {
  content: ["./src/**/*.{ts,tsx}"],
  darkMode: "media",
  theme: {
    extend: {
      fontFamily: {
        sans: ["var(--font-ui)", "ui-sans-serif", "system-ui", '"Segoe UI"', "Roboto", "Arial", "sans-serif"],
        mono: ["var(--font-code)", "ui-monospace", '"Cascadia Code"', "Menlo", "Consolas", "monospace"],
      },
      colors: {
        bg: c("bg"),
        panel: c("panel"),
        raised: c("raised"),
        line: c("line"),
        ink: c("ink"),
        muted: c("muted"),
        brand: c("brand"),
        "brand-2": c("brand-2"),
        "brand-soft": c("brand-soft"),
        "on-brand": c("on-brand"),
        brass: c("brass"),
        accent: c("accent"),
        danger: c("danger"),
        "danger-soft": c("danger-soft"),
        ok: c("ok"),
        "ok-soft": c("ok-soft"),
        warn: c("warn"),
        "warn-soft": c("warn-soft"),
        info: c("info"),
        "info-soft": c("info-soft"),
      },
      // Controls 6px, panels 8-10px: hierarchy through borders and tone, not big rounded cards.
      borderRadius: { lg: "0.375rem", xl: "0.5rem", "2xl": "0.625rem" },
      boxShadow: {
        card: "0 1px 0 rgb(var(--shadow) / 0.04)",
        lift: "0 1px 2px rgb(var(--shadow) / 0.08), 0 16px 40px -16px rgb(var(--shadow) / 0.35)",
        glow: "none",
      },
      backgroundImage: {
        "brand-gradient": "linear-gradient(rgb(var(--brand)), rgb(var(--brand)))",
        "brand-soft-gradient": "linear-gradient(rgb(var(--brand-soft)), rgb(var(--brand-soft)))",
      },
      keyframes: {
        "fade-up": { from: { opacity: "0", transform: "translateY(8px)" }, to: { opacity: "1", transform: "none" } },
        "fade-in": { from: { opacity: "0" }, to: { opacity: "1" } },
        "pop-in": { from: { opacity: "0", transform: "scale(0.96)" }, to: { opacity: "1", transform: "none" } },
        float: { "0%,100%": { transform: "translateY(0)" }, "50%": { transform: "translateY(-12px)" } },
      },
      animation: {
        "fade-up": "none",
        "fade-in": "fade-in 0.25s ease-out both",
        "pop-in": "pop-in 0.18s ease-out both",
        float: "none",
      },
    },
  },
  plugins: [],
} satisfies Config;
