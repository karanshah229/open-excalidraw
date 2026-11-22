/**
 * Deploy-time parameters, reusing the names the rest of functions/src already defines
 * (see docs/codebase/backend-functions.md §1). Defining the same param in several modules is
 * how the existing code does it; Firebase resolves them to one value.
 */
import { defineBoolean, defineString } from 'firebase-functions/params';
/** Firestore-triggered functions run next to Firestore. */
export const firestoreFunctionRegion = defineString('FIRESTORE_FUNCTION_REGION');
/** Callables and scheduled jobs. */
export const syncAccessFunctionRegion = defineString('SYNC_ACCESS_FUNCTION_REGION');
export const enforceAppCheck = defineBoolean('ASSET_ENFORCE_APP_CHECK', { default: true });
