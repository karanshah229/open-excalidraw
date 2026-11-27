// ADAPTER (Firebase Auth): signed-in browser contexts without driving Google's popup.
// A user is created in the Auth emulator over REST, then the Firebase JS SDK's own
// persisted-user record is written into the context's IndexedDB before the app boots.
// The app then restores the session exactly as it would after a real sign-in. This only
// depends on Firebase Auth's persistence format, not on any app code.
const API_KEY = 'emulator-only' // matches VITE_FIREBASE_API_KEY in apps/whiteboard/.env.measure

export async function createEmulatorUser(authUrl, { email, password = 'measure-password', displayName }) {
  const endpoint = `${authUrl}/identitytoolkit.googleapis.com/v1/accounts`
  const signUp = await fetch(`${endpoint}:signUp?key=${API_KEY}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, returnSecureToken: true }),
  }).then((r) => r.json())
  if (!signUp.idToken) throw new Error(`Auth emulator signUp failed: ${JSON.stringify(signUp)}`)
  if (displayName)
    await fetch(`${endpoint}:update?key=${API_KEY}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken: signUp.idToken, displayName, returnSecureToken: false }),
    })
  const now = String(Date.now())
  return {
    uid: signUp.localId,
    email,
    // Shape of firebase/auth UserImpl.toJSON(), the value stored in IndexedDB.
    persisted: {
      uid: signUp.localId,
      email,
      emailVerified: true,
      displayName: displayName ?? null,
      isAnonymous: false,
      photoURL: null,
      phoneNumber: null,
      tenantId: null,
      providerData: [
        {
          providerId: 'password',
          uid: email,
          displayName: displayName ?? null,
          email,
          phoneNumber: null,
          photoURL: null,
        },
      ],
      stsTokenManager: {
        refreshToken: signUp.refreshToken,
        accessToken: signUp.idToken,
        expirationTime: Date.now() + Number(signUp.expiresIn) * 1000,
      },
      createdAt: now,
      lastLoginAt: now,
      apiKey: API_KEY,
      appName: '[DEFAULT]',
    },
  }
}

/**
 * Write the persisted user into a page's origin before the app loads. The page is first
 * pointed at a static asset of the same origin so no app code runs during the write.
 */
export async function seedSignedInUser(page, appUrl, user) {
  await page.goto(`${appUrl}/favicon.svg`, { waitUntil: 'domcontentloaded' })
  await page.evaluate(
    (key, value) =>
      new Promise((resolve, reject) => {
        const open = indexedDB.open('firebaseLocalStorageDb', 1)
        open.onupgradeneeded = () => open.result.createObjectStore('firebaseLocalStorage', { keyPath: 'fbase_key' })
        open.onerror = () => reject(open.error)
        open.onsuccess = () => {
          const tx = open.result.transaction('firebaseLocalStorage', 'readwrite')
          tx.objectStore('firebaseLocalStorage').put({ fbase_key: key, value })
          tx.oncomplete = () => {
            open.result.close()
            resolve()
          }
          tx.onerror = () => reject(tx.error)
        }
      }),
    `firebase:authUser:${user.persisted.apiKey ?? API_KEY}:[DEFAULT]`,
    user.persisted,
  )
}
