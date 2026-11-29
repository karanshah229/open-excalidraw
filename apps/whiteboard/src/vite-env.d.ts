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
  readonly VITE_FIREBASE_FUNCTIONS_EMULATOR_PORT?: string
  /** 'true': plain edits save as delta documents (delta saves phase 3, dev flag). */
  readonly VITE_DELTA_SAVES?: string
}
