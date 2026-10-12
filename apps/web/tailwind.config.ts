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
        rail: c("rail"),
        "rail-2": c("rail-2"),
        "rail-3": c("rail-3"),
        "rail-ink": c("rail-ink"),
        "rail-muted": c("rail-muted"),
        "rail-line": c("rail-line"),
      },
      // A radius ladder by rank: controls 10-12px, surfaces 18px, the rail 22px.
      borderRadius: { lg: "0.625rem", xl: "0.75rem", "2xl": "1.125rem", "3xl": "1.375rem" },
      boxShadow: {
        card: "0 1px 2px rgb(var(--shadow) / 0.04), 0 10px 28px -14px rgb(var(--shadow) / 0.14)",
        lift: "0 2px 6px rgb(var(--shadow) / 0.06), 0 24px 56px -20px rgb(var(--shadow) / 0.38)",
        rail: "0 20px 50px -24px rgb(var(--shadow) / 0.55)",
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
