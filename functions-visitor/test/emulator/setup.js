/** People and calls for the tests that run in the emulators (npm run test:emulator). */
process.env.OPENROUTER_SEAL = "0".repeat(64);
const admin = require("firebase-admin");
if (!process.env.FIRESTORE_EMULATOR_HOST || !process.env.FIREBASE_AUTH_EMULATOR_HOST) throw new Error("Only in the emulators: npm run test:emulator");
if (!admin.apps.length) admin.initializeApp({ projectId: "demo-bitsin", storageBucket: "demo-bitsin.appspot.com" });
const AUTH = `http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}/identitytoolkit.googleapis.com/v1/accounts`;
const post = async (what, body) => (await fetch(`${AUTH}:${what}?key=x`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).json();

/** Someone who signed in with Google. */
const google = async (name) => {
  const id = encodeURIComponent(JSON.stringify({ sub: name, email: `${name}@example.com`, email_verified: true }));
  const got = await post("signInWithIdp", { postBody: `id_token=${id}&providerId=google.com`, requestUri: "http://localhost", returnSecureToken: true, returnIdpCredential: true });
  return { uid: got.localId, token: got.idToken };
};
/** Someone who made up an email address and a password. */
const made = async (name) => { const got = await post("signUp", { email: `${name}@example.com`, password: "secret1", returnSecureToken: true }); return { uid: got.localId, token: got.idToken }; };

/** One call of the `reader` function: { status, …answer }. */
async function call(who, body, { method = "POST", address = "203.0.113.7" } = {}) {
  const { handler } = require("../../reader");
  return new Promise((resolve, reject) => {
    const res = { code: 200, set() { return this; }, status(n) { this.code = n; return this; }, json(x) { resolve({ status: this.code, ...x }); } };
    handler({ method, body, headers: { ...(who ? { authorization: `Bearer ${who.token}` } : {}), "x-forwarded-for": address }, ip: address, get: () => undefined }, res).catch(reject);
  });
}
module.exports = { admin, google, made, call };
