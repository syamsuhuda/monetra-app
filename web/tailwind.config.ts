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
          // Monochrome Neo-Bank surfaces (Light & Dark)
          lightBg: "#F5F5F7",
          lightCard: "#FFFFFF",
          lightMuted: "#EFEFF2",
          lightBorder: "rgba(0, 0, 0, 0.08)",
          darkBg: "#09090B",
          darkCard: "#131316",
          darkMuted: "#1B1B1F",
          darkBorder: "rgba(255, 255, 255, 0.08)",
          // Monochrome primary accent tokens
          ink: "#0F0F12",
          inkHover: "#27272A",
          darkInk: "#FAFAFA",
          darkInkHover: "#E4E4E7",
          // Legacy accent tokens mapped safely to high-contrast monochrome for Stage 2 & 3 components
          cobalt: "#0F0F12",
          cobaltStrong: "#18181B",
          cobaltSoft: "#EFEFF2",
          cobaltDark: "#27272A",
          cobaltDarkText: "#E4E4E7",
          obsidian: "#0F0F12",
          obsidianDark: "#131316",
          obsidianBorder: "rgba(255, 255, 255, 0.12)",
          // Semantic finance colors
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
