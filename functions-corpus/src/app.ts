/**
 * The default Firebase app, made once a process. Every function here that uses Firestore, Storage or a
 * task queue asks for it with `ensureApp()` first.
 *
 * **Never `if (!getApps().length) initializeApp()`.** When a request carries a sign-in token,
 * firebase-functions makes an app of its own to check it, under another name, before the handler runs.
 * `getApps()` then has one entry and there is still no default app, so that guard skips the very call
 * that is needed and `getFirestore()` throws "The default Firebase app does not exist". A request
 * without a token never makes that app, so an unsigned check passes (PLAN, "The corpus callables failed
 * for every signed-in request").
 */
export async function ensureApp(): Promise<void> {
  const { getApps, initializeApp } = await import("firebase-admin/app");
  if (!getApps().some((a) => a.name === "[DEFAULT]")) initializeApp();
}
