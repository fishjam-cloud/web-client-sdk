import { createServer } from "node:http";
import { readFileSync, existsSync } from "node:fs";
import { createPrivateKey, createSign, randomUUID } from "node:crypto";
import { connect as http2Connect } from "node:http2";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

/** Load KEY=VALUE pairs from a .env file into process.env (does not override). */
function loadEnv(path = ".env") {
  if (!existsSync(path)) return;
  for (const raw of readFileSync(path, "utf8").split("\n")) {
    const line = raw.replace(/#.*$/, "").trim();
    if (!line.includes("=")) continue;
    const key = line.slice(0, line.indexOf("=")).trim();
    let value = line.slice(line.indexOf("=") + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = value;
  }
}

loadEnv();

const PORT = Number(process.env.PORT || 8787);
const APNS_KEY_PATH = process.env.APNS_KEY_PATH;
const APNS_KEY_ID = process.env.APNS_KEY_ID;
const APNS_TEAM_ID = process.env.APNS_TEAM_ID;
// Certificate auth. Priority: APNS_PEM_PATH (certificate + private key in one PEM file),
// then APNS_P12_PATH (.p12 export), then the .p8 token key.
const APNS_PEM_PATH = process.env.APNS_PEM_PATH;
const APNS_P12_PATH = process.env.APNS_P12_PATH;
const APNS_P12_PASSWORD = process.env.APNS_P12_PASSWORD || "";
const USES_CERTIFICATE = Boolean(APNS_PEM_PATH || APNS_P12_PATH);
const APNS_AUTH_LABEL = APNS_PEM_PATH
  ? "certificate (.pem)"
  : APNS_P12_PATH
    ? "certificate (.p12)"
    : "token (.p8)";
// Must match the bundle id the certificate was issued for.
const IOS_BUNDLE_ID = process.env.IOS_BUNDLE_ID || "io.fishjam.example.voipcall";
const APNS_ENV = process.env.APNS_ENV === "production" ? "production" : "sandbox";
const APNS_HOST =
  APNS_ENV === "production"
    ? "api.push.apple.com"
    : "api.sandbox.push.apple.com";

/** @type {Map<string, { platform: 'ios'|'android', token: string, registeredAt: number }>} */
const users = new Map();

let firebaseApp = null;
async function getFirebaseMessaging() {
  if (!process.env.GOOGLE_APPLICATION_CREDENTIALS) {
    throw new Error("GOOGLE_APPLICATION_CREDENTIALS is not set");
  }
  const imported = await import("firebase-admin");
  const admin = imported.default;
  if (!firebaseApp) {
    firebaseApp = admin.initializeApp({
      credential: admin.credential.applicationDefault(),
    });
  }
  return admin.messaging();
}

let apnsJwt = null;
let apnsJwtExpiresAt = 0;
function getApnsJwt() {
  const now = Math.floor(Date.now() / 1000);
  if (apnsJwt && now < apnsJwtExpiresAt - 60) return apnsJwt;
  if (!APNS_KEY_PATH || !APNS_KEY_ID || !APNS_TEAM_ID) {
    throw new Error("APNS_KEY_PATH, APNS_KEY_ID and APNS_TEAM_ID are required for iOS pushes");
  }
  const keyPem = readFileSync(resolve(APNS_KEY_PATH), "utf8");
  const header = Buffer.from(
    JSON.stringify({ alg: "ES256", kid: APNS_KEY_ID })
  ).toString("base64url");
  const claims = Buffer.from(
    JSON.stringify({ iss: APNS_TEAM_ID, iat: now })
  ).toString("base64url");
  const signingInput = `${header}.${claims}`;
  const key = createPrivateKey(keyPem);
  const signature = createSign("SHA256")
    .update(signingInput)
    .sign(key)
    .toString("base64url");
  apnsJwt = `${signingInput}.${signature}`;
  apnsJwtExpiresAt = now + 3500;
  return apnsJwt;
}

/** Certificate mode: the client TLS certificate is the credential, so no bearer header is sent. */
function apnsAuthHeaders() {
  if (USES_CERTIFICATE) return {};
  return { authorization: `bearer ${getApnsJwt()}` };
}

function connectApns() {
  if (APNS_PEM_PATH) {
    if (!existsSync(APNS_PEM_PATH)) {
      throw new Error(`APNS_PEM_PATH file not found: ${APNS_PEM_PATH}`);
    }
    // The PEM holds the certificate and its private key; Node reads both from the same file.
    const pem = readFileSync(resolve(APNS_PEM_PATH));
    return http2Connect(`https://${APNS_HOST}`, { cert: pem, key: pem });
  }
  if (APNS_P12_PATH) {
    if (!existsSync(APNS_P12_PATH)) {
      throw new Error(`APNS_P12_PATH file not found: ${APNS_P12_PATH}`);
    }
    return http2Connect(`https://${APNS_HOST}`, {
      pfx: readFileSync(resolve(APNS_P12_PATH)),
      passphrase: APNS_P12_PASSWORD,
    });
  }
  return http2Connect(`https://${APNS_HOST}`);
}

function sendApnsVoip(deviceToken, payload) {
  return new Promise((resolvePromise, reject) => {
    const client = connectApns();
    client.on("error", reject);
    const body = JSON.stringify(payload);
    const req = client.request({
      ":method": "POST",
      ":path": `/3/device/${deviceToken}`,
      ...apnsAuthHeaders(),
      "apns-topic": `${IOS_BUNDLE_ID}.voip`,
      "apns-push-type": "voip",
      "apns-priority": "10",
      "apns-expiration": "0",
      "content-type": "application/json",
      "content-length": Buffer.byteLength(body),
    });
    let responseData = "";
    let status = 0;
    req.on("response", (headers) => {
      status = headers[":status"];
    });
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      responseData += chunk;
    });
    req.on("end", () => {
      client.close();
      let parsed = null;
      try {
        parsed = responseData ? JSON.parse(responseData) : null;
      } catch {
        parsed = { raw: responseData };
      }
      resolvePromise({ status, body: parsed });
    });
    req.on("error", (err) => {
      client.close();
      reject(err);
    });
    req.end(body);
  });
}

async function sendFcm(token, data) {
  const messaging = await getFirebaseMessaging();
  const stringData = Object.fromEntries(
    Object.entries(data).map(([k, v]) => [k, String(v)])
  );
  const messageId = await messaging.send({
    token,
    data: stringData,
    android: { priority: "high", ttl: 0 },
  });
  return { messageId };
}

function readJson(req) {
  return new Promise((resolvePromise, reject) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 1_000_000) {
        reject(new Error("body too large"));
        req.destroy();
      }
    });
    req.on("end", () => {
      if (!raw) {
        resolvePromise({});
        return;
      }
      try {
        resolvePromise(JSON.parse(raw));
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET,POST,OPTIONS",
    "access-control-allow-headers": "content-type",
  });
  res.end(payload);
}

const server = createServer(async (req, res) => {
  if (req.method === "OPTIONS") {
    sendJson(res, 204, {});
    return;
  }

  try {
    const url = new URL(req.url || "/", `http://${req.headers.host}`);

    if (req.method === "GET" && url.pathname === "/users") {
      const list = [...users.entries()].map(([userId, info]) => ({
        userId,
        platform: info.platform,
        tokenPreview: `${info.token.slice(0, 8)}…${info.token.slice(-6)}`,
        ageSeconds: Math.round((Date.now() - info.registeredAt) / 1000),
      }));
      sendJson(res, 200, { users: list });
      return;
    }

    if (req.method === "POST" && url.pathname === "/register") {
      const body = await readJson(req);
      const userId = String(body.userId || "").trim();
      const platform = body.platform === "android" ? "android" : "ios";
      const token = String(body.token || "").trim();
      if (!userId || !token) {
        sendJson(res, 400, { error: "userId and token are required" });
        return;
      }
      users.set(userId, { platform, token, registeredAt: Date.now() });
      console.log(`[register] ${userId} (${platform})`);
      sendJson(res, 200, { ok: true });
      return;
    }

    if (req.method === "POST" && url.pathname === "/call") {
      const body = await readJson(req);
      const from = String(body.from || "").trim();
      const to = String(body.to || "").trim();
      const roomName = String(body.roomName || "").trim() || `room-${randomUUID().slice(0, 8)}`;
      const isVideo = Boolean(body.isVideo);
      if (!from || !to) {
        sendJson(res, 400, { error: "from and to are required" });
        return;
      }
      const target = users.get(to);
      if (!target) {
        sendJson(res, 404, { error: `user '${to}' is not registered` });
        return;
      }

      const payload = {
        roomName,
        displayName: from,
        handle: from,
        isVideo,
      };

      console.log(`[call] ${from} → ${to} (${target.platform}) room=${roomName}`);

      if (target.platform === "ios") {
        const result = await sendApnsVoip(target.token, payload);
        sendJson(res, result.status === 200 ? 200 : 502, {
          ok: result.status === 200,
          platform: "ios",
          roomName,
          apns: result,
        });
        return;
      }

      const fcmPayload = {
        fishjam: "voip-incoming",
        ...payload,
        isVideo: String(isVideo),
      };
      const result = await sendFcm(target.token, fcmPayload);
      sendJson(res, 200, { ok: true, platform: "android", roomName, fcm: result });
      return;
    }

    sendJson(res, 404, { error: "not found" });
  } catch (err) {
    console.error(err);
    sendJson(res, 500, { error: err.message || String(err) });
  }
});

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  server.listen(PORT, () => {
    console.log(`VoIP test server on http://0.0.0.0:${PORT}`);
    console.log(
      `APNs: ${APNS_HOST} topic=${IOS_BUNDLE_ID}.voip auth=${APNS_AUTH_LABEL}`
    );
    console.log(
      `FCM: ${process.env.GOOGLE_APPLICATION_CREDENTIALS ? "configured" : "not configured"}`
    );
  });
}
