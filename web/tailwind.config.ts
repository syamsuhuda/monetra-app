import type { Config } from "tailwindcss";

export default {
  content: ["./index.html", "./src/**/*.{ts,tsx}"],
  darkMode: "media",
  theme: {
    extend: {
      fontFamily: {
        sans: [
          '"Plus Jakarta Sans"',
          "ui-sans-serif",
          "system-ui",
          "-apple-system",
          "BlinkMacSystemFont",
          '"Segoe UI"',
          "Roboto",
          "sans-serif",
        ],
      },
      colors: {
        monetra: {
          // Neo-Bank Bento surfaces (also back-compatible with existing lightBg/darkBg classes)
          lightBg: "#F2F4F7",
          lightCard: "#FFFFFF",
          lightMuted: "#F6F8FB",
          lightBorder: "#E4E7EC",
          darkBg: "#0B0E14",
          darkCard: "#141923",
          darkMuted: "#1B2230",
          darkBorder: "#232B3B",
          // Primary Brand Accent (Electric Cobalt)
          cobalt: "#2563EB",
          cobaltStrong: "#1D4ED8",
          cobaltSoft: "#EFF6FF",
          cobaltDark: "#3B82F6",
          cobaltDarkText: "#60A5FA",
          // Hero Obsidian Card surface
          obsidian: "#0F172A",
          obsidianDark: "#161E2E",
          obsidianBorder: "#2A354D",
          // Semantic finance colors (retained emerald tokens for Phase 2/3 components + positive meaning)
          emerald: "#10B981",
          emeraldDark: "#059669",
        },
      },
      keyframes: {
        shake: {
          "0%, 100%": { transform: "translateX(0)" },
          "20%": { transform: "translateX(-8px)" },
          "40%": { transform: "translateX(8px)" },
          "60%": { transform: "translateX(-6px)" },
          "80%": { transform: "translateX(6px)" },
        },
      },
      animation: {
        shake: "shake 0.38s cubic-bezier(0.36, 0.07, 0.19, 0.97) both",
      },
    },
  },
  plugins: [],
} satisfies Config;
