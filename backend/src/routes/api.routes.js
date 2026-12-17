/**
 * API Routes Module
 * 
 * Centralized definition of all backend REST API paths and handlers.
 * Kept in this single file for complete clarity and easy future modifications.
 */

const express = require("express");
const router = express.Router();

const { getRoomMessages, getDatabaseStatus, saveFcmToken } = require("../database/database");
const { getRoomMembers } = require("../socket");
const { sendPushNotification } = require("../services/fcmService");
const { verifyRoomCredentials } = require("../utils/security");

/**
 * All API endpoint paths defined in one single object
 */
const API_PATHS = {
  STATUS: "/status",
  DB_STATUS: "/db-status",
  ICE_SERVERS: "/ice-servers",
  FCM_REGISTER: "/fcm/register",
  FCM_TEST: "/fcm/test"
};

const DEFAULT_STUN_SERVERS = [
  { urls: "stun:stun.l.google.com:19302" },
  { urls: "stun:stun1.l.google.com:19302" },
  { urls: "stun:stun2.l.google.com:19302" },
  { urls: "stun:stun.cloudflare.com:3478" }
];

let cachedDynamicIce = {
  expiresAt: 0,
  servers: null
};

async function resolveIceServers() {
  const servers = [];

  // 1. Optional full JSON override
  if (process.env.ICE_SERVERS_JSON) {
    try {
      const parsed = JSON.parse(process.env.ICE_SERVERS_JSON);
      if (Array.isArray(parsed)) {
        servers.push(...parsed);
      }
    } catch (err) {
      console.warn("⚠️ Invalid ICE_SERVERS_JSON:", err.message);
    }
  }

  // 2. Static TURN server credentials (e.g., coturn, Metered static, ExpressTURN)
  if (process.env.TURN_URLS) {
    const urls = process.env.TURN_URLS.split(",")
      .map((u) => u.trim())
      .filter(Boolean);
    if (urls.length > 0) {
      const entry = { urls: urls.length === 1 ? urls[0] : urls };
      if (process.env.TURN_USERNAME) entry.username = process.env.TURN_USERNAME;
      if (process.env.TURN_CREDENTIAL) entry.credential = process.env.TURN_CREDENTIAL;
      servers.push(entry);
    }
  }

  // 3. Dynamic ephemeral TURN credentials (Metered.ca OpenRelay or Cloudflare TURN)
  const now = Date.now();
  if (cachedDynamicIce.servers && cachedDynamicIce.expiresAt > now) {
    servers.push(...cachedDynamicIce.servers);
  } else {
    const meteredHost = process.env.METERED_DOMAIN || process.env.METERED_APP_NAME;
    const meteredKey = process.env.METERED_API_KEY;
    const cfTokenId = process.env.CLOUDFLARE_TURN_TOKEN_ID;
    const cfApiToken = process.env.CLOUDFLARE_TURN_API_TOKEN;

    if (meteredHost && meteredKey) {
      try {
        const domain = meteredHost.includes(".") ? meteredHost : `${meteredHost}.metered.live`;
        const resp = await fetch(
          `https://${domain}/api/v1/turn/credentials?apiKey=${encodeURIComponent(meteredKey)}`,
          { signal: AbortSignal.timeout(4000) }
        );
        if (resp.ok) {
          const data = await resp.json();
          if (Array.isArray(data) && data.length > 0) {
            cachedDynamicIce = { expiresAt: now + 10 * 60 * 1000, servers: data };
            servers.push(...data);
          }
        }
      } catch (err) {
        console.warn("⚠️ Metered TURN credential fetch failed:", err.message);
      }
    } else if (cfTokenId && cfApiToken) {
      try {
        const resp = await fetch(
          `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(cfTokenId)}/credentials/generate-ice-servers`,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${cfApiToken}`,
              "Content-Type": "application/json"
            },
            body: JSON.stringify({ ttl: 86400 }),
            signal: AbortSignal.timeout(4000)
          }
        );
        if (resp.ok) {
          const data = await resp.json();
          const cfServers = Array.isArray(data?.iceServers) ? data.iceServers : (data?.iceServers ? [data.iceServers] : []);
          if (cfServers.length > 0) {
            cachedDynamicIce = { expiresAt: now + 6 * 60 * 60 * 1000, servers: cfServers };
            servers.push(...cfServers);
          }
        }
      } catch (err) {
        console.warn("⚠️ Cloudflare TURN credential fetch failed:", err.message);
      }
    }
  }

  // Always include reliable public STUN servers as baseline
  const combined = [...servers, ...DEFAULT_STUN_SERVERS];
  const hasTurn = combined.some((s) => {
    const list = Array.isArray(s.urls) ? s.urls : [s.urls];
    return list.some((u) => typeof u === "string" && /^turns?:/i.test(u));
  });

  return { iceServers: combined, hasTurn };
}

// -------------------------------------------------------------
// 1. Diagnostic Endpoints
// -------------------------------------------------------------

// GET /api/status - Server health & active socket connections
router.get(API_PATHS.STATUS, (req, res) => {
  const roomMembers = getRoomMembers();
  res.json({
    status: "ok",
    connectedUsers: roomMembers.size,
    roles: Array.from(roomMembers.keys()),
    timestamp: Date.now()
  });
});

// GET /api/db-status - Database (Supabase / PostgreSQL) connection & statistics
router.get(API_PATHS.DB_STATUS, async (req, res) => {
  const dbStatus = getDatabaseStatus();
  const roomMembers = getRoomMembers();
  let totalCount = 0;
  try {
    const msgs = await getRoomMessages("0202", 1000);
    totalCount = msgs.length;
  } catch (e) {
    // Ignore db count errors in status report
  }

  res.json({
    activeDatabase: dbStatus.usePostgres ? "PostgreSQL (Supabase Cloud)" : "Local JSON File Fallback",
    hasDatabaseUrlConfigured: dbStatus.hasDatabaseUrl,
    usePostgres: dbStatus.usePostgres,
    lastDbError: dbStatus.lastDbError || null,
    totalMessagesInRoom0202: totalCount,
    connectedRoles: Array.from(roomMembers.keys()),
    timestamp: Date.now()
  });
});

// GET /api/ice-servers - WebRTC STUN/TURN configuration for cross-network calls
router.get(API_PATHS.ICE_SERVERS, async (req, res) => {
  try {
    const { iceServers, hasTurn } = await resolveIceServers();
    res.json({ ok: true, iceServers, hasTurn });
  } catch (err) {
    res.json({ ok: true, iceServers: DEFAULT_STUN_SERVERS, hasTurn: false });
  }
});

// -------------------------------------------------------------
// 2. FCM Push Notification Endpoints
// -------------------------------------------------------------

// POST /api/fcm/register - Register device FCM token
router.post(API_PATHS.FCM_REGISTER, async (req, res) => {
  try {
    const { roomId, roomPassword, role, token } = req.body || {};
    const targetRoomId = String(roomId || "0202").trim();
    const cleanRole = String(role || "").trim().toLowerCase();

    if (cleanRole !== "he" && cleanRole !== "she") {
      return res.status(400).json({ ok: false, error: "Role must be 'he' or 'she'." });
    }
    if (!token || typeof token !== "string" || token.length < 10) {
      return res.status(400).json({ ok: false, error: "Valid FCM registration token is required." });
    }

    if (!verifyRoomCredentials(targetRoomId, roomPassword)) {
      return res.status(401).json({ ok: false, error: "Invalid Room ID or Password. Access denied." });
    }

    await saveFcmToken(targetRoomId, cleanRole, token);
    console.log(`✅ [FCM API] Registered token for ${cleanRole.toUpperCase()} in room "${targetRoomId}".`);

    res.json({
      ok: true,
      message: `Token registered for ${cleanRole === "he" ? "Harry" : "Elira"}.`,
      role: cleanRole,
      roomId: targetRoomId
    });
  } catch (err) {
    console.error("❌ /api/fcm/register error:", err.message);
    res.status(500).json({ ok: false, error: "Server error registering device token." });
  }
});

// POST /api/fcm/test - Test push notification endpoint
router.post(API_PATHS.FCM_TEST, async (req, res) => {
  try {
    const { roomId, roomPassword, role } = req.body || {};
    const targetRoomId = String(roomId || "0202").trim();
    const targetRole = String(role || "").trim().toLowerCase();

    if (!verifyRoomCredentials(targetRoomId, roomPassword)) {
      return res.status(401).json({ ok: false, error: "Access denied." });
    }

    const senderRole = targetRole === "he" ? "she" : "he";
    const senderName = senderRole === "he" ? "Harry" : "Elira";

    const result = await sendPushNotification({
      targetRole,
      roomId: targetRoomId,
      type: "message",
      senderName,
      senderRole,
      title: `Test Message from ${senderName}`,
      body: "Push notifications are working properly!"
    });

    res.json({ ok: result.ok, result });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

module.exports = {
  router,
  API_PATHS
};
