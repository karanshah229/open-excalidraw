/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_FIREBASE_API_KEY?: string
  readonly VITE_FIREBASE_AUTH_DOMAIN?: string
  readonly VITE_FIREBASE_PROJECT_ID?: string
  readonly VITE_FIREBASE_STORAGE_BUCKET?: string
  readonly VITE_FIREBASE_MESSAGING_SENDER_ID?: string
  readonly VITE_FIREBASE_APP_ID?: string
  readonly VITE_FIREBASE_DATABASE_URL?: string
  readonly VITE_USE_FIREBASE_EMULATOR?: string
  readonly VITE_RECAPTCHA_SITE_KEY?: string
  readonly VITE_FIREBASE_APPCHECK_KEY?: string
  readonly VITE_FIREBASE_APPCHECK_DEBUG_TOKEN?: string
  /** Board core: `v1` (default, legacy chunked scenes) or `v2` (ADR 008 simple core). */
  readonly VITE_BOARD_CORE?: 'v1' | 'v2'
  readonly VITE_FIREBASE_FUNCTIONS_EMULATOR_PORT?: string
}
