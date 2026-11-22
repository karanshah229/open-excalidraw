/** Browser integration fixture exports for collaboration suites. Not imported by the application. */
export { convertToExcalidrawElements } from '@excalidraw/excalidraw'
if (import.meta.env.VITE_USE_FIREBASE_EMULATOR !== 'true' || !import.meta.env.VITE_FIREBASE_PROJECT_ID?.startsWith('demo-')) throw new Error('History fixtures require disposable demo emulators.')
