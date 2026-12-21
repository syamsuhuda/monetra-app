export interface Env {
  // Supabase
  SUPABASE_URL: string;
  SUPABASE_SERVICE_ROLE_KEY: string;

  // Meta WhatsApp Business Cloud API (optional so Telegram/Web-only deployments work cleanly)
  META_WHATSAPP_TOKEN?: string;
  META_PHONE_NUMBER_ID?: string;
  META_VERIFY_TOKEN?: string;
  META_APP_SECRET?: string;
  ALLOWED_WA_NUMBERS?: string;

  // Self-hosted WA Gateway (Baileys v7 / wa-gateway) & Ecosystem Watchdog
  WA_GATEWAY_WEBHOOK_SECRET?: string;
  ALLOWED_WA_PHONES?: string;
  WA_GATEWAY_HEALTH_URL?: string;
  WA_GATEWAY_API_KEY?: string;
  WA_GATEWAY_INTERNAL_HEALTH_URL?: string;
  WA_GATEWAY_SEND_URL?: string;
  RECURRING_BILL_WA_PHONE?: string;
  TANDA_HEALTH_URL?: string;
  TANDA_HEALTH_TOKEN?: string;
  WA_WATCHDOG_FAIL_THRESHOLD?: string;
  WA_WATCHDOG_ALERT_COOLDOWN_MINUTES?: string;
  WA_WATCHDOG_TIMEOUT_MS?: string;
  WATCHDOG_HEARTBEAT_URL?: string;
  RECURRING_BILL_HEARTBEAT_URL?: string;

  // Telegram Bot API (optional so WhatsApp/Web-only deployments work cleanly)
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_WEBHOOK_SECRET?: string;
  ALLOWED_TELEGRAM_IDS?: string;

  // Vendor-agnostic AI Provider (Vision OCR & Conversational Agent)
  AI_API_KEY?: string;
  AI_PROVIDER?: string;
  AI_AGENT_MODEL?: string;
  AI_VISION_MODEL?: string;
  AI_FALLBACK_MODEL?: string;
  GEMINI_FALLBACK_MODELS?: string;

  // Cross-provider OpenAI-Compatible Fallback AI (Groq / DashScope Qwen / OpenRouter)
  FALLBACK_AI_BASE_URL?: string;
  FALLBACK_AI_API_KEY?: string;
  FALLBACK_AI_TEXT_MODEL?: string;
  FALLBACK_AI_VISION_MODEL?: string;
  FALLBACK_AI_PROVIDER_NAME?: string;

  // App Identity & Single-User Web Auth (Monetra PWA)
  BOT_NAME?: string;
  USER_FULL_NAME?: string;
  USER_NICKNAME?: string;
  APP_USER_ID?: string;
  APP_ACCESS_PIN?: string;
  APP_AUTH_SECRET?: string;
  PIN_PEPPER?: string;

  // Email Recovery (Resend)
  RESEND_API_KEY?: string;
  RECOVERY_EMAIL?: string;
  EMAIL_FROM?: string;

  // Public vars from wrangler.toml
  DEFAULT_TIMEZONE: string;
  META_GRAPH_API_VERSION: string;

  // Cloudflare Workers Static Assets binding (Monetra PWA)
  ASSETS?: Fetcher;
}
