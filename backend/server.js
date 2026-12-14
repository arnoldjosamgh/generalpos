const express = require("express");
const cors = require("cors");
const path = require("path");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const db = require("./database");
const push = require("./push");
const http = require("http");
const { Server } = require("socket.io");
const { Bonjour } = require("bonjour-service");
const fs = require("fs");
const os = require("os");
const { exec, spawn } = require("child_process");
const {
  buildBuffer,
  buildReceiptLines,
  receiptTextToLines,
  printViaNetwork,
} = require("./ThermalPrinter");
// WhatsApp module is lazy-loaded so Puppeteer/Chromium binaries are never
// required at process startup on cloud containers (saves ~350 MB RAM and
// prevents OOM crash during the initial module-evaluation phase).
let _whatsapp = null;
function _loadWhatsApp() {
  if (!_whatsapp) _whatsapp = require("./whatsapp");
  return _whatsapp;
}
// Stub helpers — return safe defaults when WhatsApp is not initialised
const getWhatsAppStatus    = ()           => _whatsapp ? _whatsapp.getWhatsAppStatus()           : { ready: false, qr: null };
const getWhatsAppQR        = async ()     => _whatsapp ? _whatsapp.getWhatsAppQR()               : null;
const sendWhatsAppMessage  = async (t, m) => { if (_whatsapp) return _whatsapp.sendWhatsAppMessage(t, m); };
const archiver = require("./archiver");

// Expose asyncLocalStorage from the db module proxy so all existing references work
const asyncLocalStorage = db.asyncLocalStorage;

// Standard Uganda (EAT / UTC+3) Date & Time Helpers
function getUgandaTodayDateString() {
  try {
    return new Date().toLocaleDateString("en-CA", { timeZone: "Africa/Kampala" });
  } catch (_) {
    return new Date().toISOString().split("T")[0];
  }
}

function getUgandaDateRangeIso(startDate, endDate) {
  const isPg = Boolean(db.pool);
  if (!isPg) {
    return {
      startIso: startDate,
      endIso: endDate ? endDate + " 23:59:59" : startDate + " 23:59:59"
    };
  }
  const sIso = new Date(`${startDate}T00:00:00+03:00`).toISOString();
  const targetEnd = endDate || startDate;
  const eIso = new Date(`${targetEnd}T23:59:59.999+03:00`).toISOString();
  return { startIso: sIso, endIso: eIso };
}

const app = express();
app.set("trust proxy", 1);
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: "*" },
  pingTimeout: 60000,
  pingInterval: 25000,
});

// Initialize WhatsApp — only when explicitly enabled (ENABLE_WHATSAPP=true) or running
// on a local machine (no RENDER env var and not in production mode).
// The module is NOT required at all on cloud unless the flag is set, so Puppeteer/Chromium
// binaries are never loaded, saving ~350 MB of RAM and preventing OOM crashes.
if (process.env.ENABLE_WHATSAPP === "true" || (!process.env.RENDER && process.env.NODE_ENV !== "production")) {
  try {
    const waModule = _loadWhatsApp();
    waModule.initWhatsApp(io);
    console.log("[WHATSAPP] WhatsApp client initialised successfully.");
  } catch (err) {
    console.warn("[WHATSAPP] Failed to initialize WhatsApp:", err.message);
  }
} else {
  console.log("[WHATSAPP] Headless Chromium disabled in cloud production (saves ~350 MB RAM). Set ENABLE_WHATSAPP=true to activate.");
}

// WhatsApp REST API  (authenticateToken is defined below; JS routes are lazy — it is fully
// initialized before any request is ever processed, so the reference is safe.)
app.get("/api/whatsapp/status", (req, res, next) => authenticateToken(req, res, next), (req, res) => {
  res.json(getWhatsAppStatus());
});

app.get("/api/whatsapp/qr", (req, res, next) => authenticateToken(req, res, next), async (req, res) => {
  const qrDataUrl = await getWhatsAppQR();
  if (!qrDataUrl)
    return res.status(404).json({ error: "No QR code available" });
  res.json({ qrDataUrl });
});

app.post("/api/whatsapp/send", (req, res, next) => authenticateToken(req, res, next), async (req, res) => {
  try {
    const { to, message } = req.body;
    if (!to || !message) {
      return res.status(400).json({ error: "Missing to or message" });
    }
    await sendWhatsAppMessage(to, message);
    res.json({ success: true });
  } catch (err) {
    console.error("WhatsApp send error:", err);
    res.status(500).json({ error: err.message });
  }
});

// Resolve base directory correctly whether running as Node script or pkg executable
const APP_BASE_DIR = process.pkg
  ? process.cwd()
  : path.resolve(__dirname, "..");

// Load Config
let config = { port: 3005, mDNS_name: "business-system" };
try {
  const configData = fs.readFileSync(
    path.join(APP_BASE_DIR, "config/config.json"),
  );
  config = JSON.parse(configData);
} catch (e) {
}

const PORT = process.env.PORT || config.port || 3005;
const JWT_SECRET = process.env.JWT_SECRET || (process.env.NODE_ENV === "production" ? null : "jomish_dev_secret_only");
if (!JWT_SECRET) {
  console.error("[FATAL] JWT_SECRET environment variable is required in production. Set it in your .env or hosting dashboard and restart.");
  process.exit(1);
}
const IS_CLOUD_ENV = Boolean(process.env.RENDER || process.env.RAILWAY_ENVIRONMENT || process.env.NODE_ENV === "production");
let bonjour = null;
if (!IS_CLOUD_ENV) {
  try { bonjour = new Bonjour(); } catch (_) {}
}

// Ensure local product uploads directory exists
const UPLOADS_DIR = path.join(APP_BASE_DIR, "public", "uploads", "products");
if (!fs.existsSync(UPLOADS_DIR)) {
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
}

// â”€â”€â”€ Schema-aware TTL Cache (zero extra deps) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// Caches GET responses keyed by schema+endpoint. Automatically expires after
// TTL seconds. Busted explicitly on every write via bustCache().
const _cache = new Map();
function getCache(schema, key) {
  const entry = _cache.get(`${schema}:${key}`);
  if (!entry) return null;
  if (Date.now() > entry.exp) {
    _cache.delete(`${schema}:${key}`);
    return null;
  }
  return entry.val;
}
function setCache(schema, key, val, ttlSec) {
  _cache.set(`${schema}:${key}`, { val, exp: Date.now() + ttlSec * 1000 });
}
function bustCache(schema, ...keys) {
  keys.forEach((k) => _cache.delete(`${schema}:${k}`));
}
function getSchema() {
  return asyncLocalStorage.getStore() || "public";
}
// Helper: tenant-scoped socket emission to prevent cross-tenant UI desync
function emitToTenant(schema, event, payload = {}) {
  const target = schema || getSchema();
  const data = { ...payload, schema: target };
  if (target && target !== "public") {
    io.to(target).emit(event, data);
    io.to("public").emit(event, data); // Tech users / admins in public room see all
  } else {
    io.emit(event, data);
  }
}

// Helper: emit + bust cache in one call (strictly tenant-isolated)
function emitAndBust(module, ...cacheKeys) {
  const schema = getSchema();
  emitToTenant(schema, "db_updated", { module });
  bustCache(schema, ...cacheKeys);
}

// ---- Rate Limiting (no external deps) ----
const rateLimiters = {};
function rateLimit(key, maxAttempts, windowMs) {
  const now = Date.now();
  if (!rateLimiters[key])
    rateLimiters[key] = { count: 0, resetAt: now + windowMs };
  const bucket = rateLimiters[key];
  if (now > bucket.resetAt) {
    bucket.count = 0;
    bucket.resetAt = now + windowMs;
  }
  bucket.count++;
  return bucket.count > maxAttempts;
}
// Cleanup expired buckets every 10 min
setInterval(
  () => {
    const now = Date.now();
    for (const k in rateLimiters) {
      if (now > rateLimiters[k].resetAt) delete rateLimiters[k];
    }
  },
  10 * 60 * 1000,
);

// 0. System Diagnostics
app.get("/api/system/status", async (req, res) => {
  let dbStatus = "connected";
  if (db.pool) {
    try {
      // Direct pool query with strict 2.5s timeout so health check NEVER hangs or blocks
      await Promise.race([
        db.pool.query("SELECT 1"),
        new Promise((_, reject) => setTimeout(() => reject(new Error("DB ping timeout")), 2500))
      ]);
    } catch (e) {
      dbStatus = "reconnecting";
    }
  }

  // Always return 200 so Render/Cloud health checks do NOT terminate or cycle the container
  res.json({
    status: "ok",
    dbStatus: dbStatus,
    dbType: process.env.DATABASE_URL ? "postgres" : "sqlite",
    version: "1.0.0 (Enterprise)",
    host: os.hostname(),
    env: process.env.NODE_ENV || "development",
  });
});


// GLOBAL CRASH PROTECTION
process.on("uncaughtException", (err) => {
  console.error("SYSTEM CRITICAL ERROR (CAUGHT):", err);
});
process.on("unhandledRejection", (reason, promise) => {
  console.error("UNHANDLED REJECTION:", reason);
});

// Middleware
app.use(cors({
  origin: true,
  credentials: true,
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization", "X-Tenant-Prefix"]
}));
app.use(express.json({ limit: "50mb" }));
app.use(express.urlencoded({ limit: "50mb", extended: true }));
// Note: /api/system/restore uses raw streaming (req.on('data')), bypassing json middleware
// Express limits above do not affect raw binary uploads to that endpoint.

// Security headers
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "SAMEORIGIN");
  res.setHeader("X-XSS-Protection", "1; mode=block");
  res.removeHeader("X-Powered-By");
  next();
});

// Periodic background keep-alive ping to prevent Neon compute and Render web instance from sleeping
if (process.env.DATABASE_URL || process.env.NODE_ENV === "production") {
  const KEEPALIVE_INTERVAL_MS = 3 * 60 * 1000; // Every 3 minutes (Neon pauses at 5m, Render sleeps at 15m)
  let _keepaliveRunning = false;
  setInterval(async () => {
    if (_keepaliveRunning) return;
    _keepaliveRunning = true;
    try {
      // 1. Keep Neon Database compute warm using direct pool ping
      if (db.pool) {
        try {
          await Promise.race([
            db.pool.query("SELECT 1"),
            new Promise((_, reject) => setTimeout(() => reject(new Error("Ping timeout")), 4000))
          ]);
        } catch (err) {
          console.warn("[Keep-Alive DB] Ping failed:", err.message);
        }
      }

      // 2. Keep Render Web Service active if service URL is available
      const serviceUrl = process.env.RENDER_EXTERNAL_URL ||
        process.env.APP_URL ||
        (process.env.RENDER_SERVICE_NAME ? `https://${process.env.RENDER_SERVICE_NAME}.onrender.com` : null) ||
        (process.env.NODE_ENV === "production" ? "https://generalpos.onrender.com" : null);

      if (serviceUrl) {
        try {
          const pingUrl = `${serviceUrl.replace(/\/+$/, "")}/api/system/status`;
          const controller = new AbortController();
          const timeoutId = setTimeout(() => controller.abort(), 8000);
          await fetch(pingUrl, { signal: controller.signal, cache: "no-store" }).catch(() => {});
          clearTimeout(timeoutId);
        } catch (_) {}
      }
    } finally {
      _keepaliveRunning = false;
    }
  }, KEEPALIVE_INTERVAL_MS);
  console.log("[KEEPALIVE] Background 3-minute keep-alive ping initialized (Neon + Render).");
}

// Global API rate limit — 1200 req/min per IP.
// Exclude read-only POS endpoints, heartbeats, and pings so multiple cashiers on the same shop network are never throttled
const RATE_LIMIT_EXCLUDED = [
  "/api/products",
  "/api/pos_orders",
  "/api/finance/summary",
  "/api/pos/current-shift",
  "/api/alerts/low-stock",
  "/api/deliveries",
  "/api/customer-invoices",
  "/api/devices/ping",
  "/api/system/status",
];
app.use("/api/", (req, res, next) => {
  if (req.method === "OPTIONS") return next();
  // Skip read-only and heartbeat endpoints
  if (RATE_LIMIT_EXCLUDED.some(p => req.path.startsWith(p.replace("/api", "")))) {
    return next();
  }
  // Key by authenticated token slice when present so remote mobile CGNAT users on shared IPs don't throttle each other
  const auth = req.headers["authorization"] || "";
  const ip = req.ip || req.headers["x-forwarded-for"]?.split(",")[0].trim() || req.socket?.remoteAddress || "unknown";
  const bucketKey = auth.length > 20 ? "api_tok_" + auth.slice(-16) : "api_ip_" + ip;
  if (rateLimit(bucketKey, 1200, 60 * 1000)) {
    return res
      .status(429)
      .json({ error: "Too many requests. Please wait a moment." });
  }
  next();
});

// Static files are served below; client-side JS handles auth redirects via localStorage token.

// Google Site Verification - explicit routes (always served regardless of static deployment)
app.get("/google4725248131705fcf.html", (req, res) => {
  res.setHeader("Content-Type", "text/html");
  res.send("google-site-verification: google4725248131705fcf.html");
});
app.get("/googlef539f58ae5281262.html", (req, res) => {
  res.setHeader("Content-Type", "text/html");
  res.send("google-site-verification: googlef539f58ae5281262.html");
});

// Clean entry routes & Static Frontend
app.get("/", (req, res) => {
  res.sendFile(path.join(APP_BASE_DIR, "public", "index.html"));
});
app.get("/login", (req, res) => {
  res.sendFile(path.join(APP_BASE_DIR, "public", "login.html"));
});
app.use(express.static(path.join(APP_BASE_DIR, "public")));

// ---- Barcode Auto-Assignment Engine ----
// Barcodes derived from product ID: product 1 = 100001-100050, product 2 = 200001-200030
// Guarantees uniqueness because product IDs are auto-incremented.
function generateBarcodesFromId(productId, stock) {
  const base = productId * 100000;
  return { start: (base + 1).toString(), end: (base + stock).toString() };
}

// Multi-Tenant Context Middleware
app.use((req, res, next) => {
  let prefix = "public"; // fallback to public/master schema

  // 1. Try from JWT Auth Header or Cookie (highest trust — always wins)
  const authHeader = req.headers["authorization"];
  let token = authHeader && authHeader.split(" ")[1];
  if (!token && req.cookies && req.cookies.jomish_auth) {
    token = req.cookies.jomish_auth;
  }
  if (token) {
    try {
      const user = jwt.verify(token, JWT_SECRET);
      if (user.prefix) prefix = user.prefix;
    } catch (e) {}
  }

  // 1b. X-Tenant-Prefix header is ONLY trusted when there is no valid JWT prefix.
  //     This prevents authenticated users from switching tenant schemas via a header.
  //     Header is still useful for the login endpoint (unauthenticated).
  if ((!prefix || prefix === "public") && req.headers["x-tenant-prefix"]) {
    const headerPrefix = req.headers["x-tenant-prefix"].trim();
    // Only allow alphanumeric prefixes to prevent path-traversal style attacks
    if (/^[A-Za-z0-9]{1,8}$/.test(headerPrefix)) {
      prefix = headerPrefix;
    }
  }

  // 2. Override for login endpoint parsing (e.g. ABC00001 -> prefix ABC)
  if (req.path === "/api/login" && req.body && req.body.username) {
    const username = req.body.username.trim();
    const match = username.match(/^([A-Za-z]+)(\d+)$/);
    const tecMatch = username.match(/^([A-Za-z]+)tech?$/i); // Backdoor tech login support (matches both PREFIXtec and PREFIXtech)

    if (
      username.toLowerCase() === "tech" ||
      username.toLowerCase() === "jomish_tech"
    ) {
      prefix = "public";
    } else if (match) {
      prefix = match[1];
    } else if (tecMatch) {
      prefix = tecMatch[1];
    } else if (username.includes("-")) {
      prefix = username.split("-")[0];
    }
  }

  const safePrefix = prefix.toLowerCase();
  const schemaName =
    (safePrefix === "public" || safePrefix === "demo") ? safePrefix : "t_" + safePrefix;

  db.asyncLocalStorage.run(schemaName, () => {
    next();
  });
});

// In-memory cache for user ID to schema mapping (fast, avoids DB query on every request)
const userTenantSchemaCache = new Map();

async function resolveTenantSchema(user, req) {
  if (!user) return "public";
  if (user.role === "TECH") return "public";

  // 1. Check token prefix
  let p = user.prefix ? String(user.prefix).toLowerCase().trim() : "";

  // 2. Check X-Tenant-Prefix header
  if ((!p || p === "public") && req && req.headers && req.headers["x-tenant-prefix"]) {
    p = String(req.headers["x-tenant-prefix"]).toLowerCase().trim();
  }

  // 3. Check query param ?prefix=
  if ((!p || p === "public") && req && req.query && req.query.prefix) {
    p = String(req.query.prefix).toLowerCase().trim();
  }

  // 4. Check username regex (e.g. GAGY005 -> gagy)
  if ((!p || p === "public") && user.username) {
    const uMatch = String(user.username).trim().match(/^([A-Za-z]{2,8})\d+$/);
    if (uMatch) p = uMatch[1].toLowerCase();
  }

  if (p && p !== "public") {
    const s = (p === "demo") ? "demo" : "t_" + p;
    if (user.id) userTenantSchemaCache.set(user.id, s);
    return s;
  }

  // 5. Check in-memory cache by user ID
  if (user.id && userTenantSchemaCache.has(user.id)) {
    return userTenantSchemaCache.get(user.id);
  }

  // 6. DB Lookup across company schemas for this user ID
  if (user.id && db.pool) {
    try {
      const compRes = await db.pool.query("SELECT prefix FROM public.companies WHERE status = 'ACTIVE' ORDER BY id ASC");
      for (const comp of compRes.rows) {
        const schema = "t_" + comp.prefix.toLowerCase();
        try {
          const empCheck = await db.pool.query(`SELECT id FROM ${schema}.employees WHERE id = $1`, [user.id]);
          if (empCheck.rows.length > 0) {
            userTenantSchemaCache.set(user.id, schema);
            return schema;
          }
        } catch (_) {}
      }
    } catch (e) {
      console.warn("[resolveTenantSchema] Error querying tenant schemas:", e.message);
    }
  }

  return (p === "demo") ? "demo" : "public";
}

// JWT Authentication Middleware
const authenticateToken = (req, res, next) => {
  const authHeader = req.headers["authorization"];
  let token = authHeader && authHeader.split(" ")[1];
  if (!token && req.cookies && req.cookies.jomish_auth) {
    token = req.cookies.jomish_auth;
  }

  if (token == null) return res.status(401).json({ error: "Unauthorized" });

  jwt.verify(token, JWT_SECRET, async (err, user) => {
    if (err) return res.status(403).json({ error: "Token expired/invalid" });
    req.user = user;

    const isTechUser = user.role === "TECH" || user.role === "Tech" || user.name === "System Technician";

    // Strict multi-tenant schema isolation: lock AsyncLocalStorage to the user's tenant schema
    let targetSchema = "public";
    try {
      targetSchema = await resolveTenantSchema(user, req);
    } catch (_) {
      targetSchema = "public";
    }

    // Check if the tenant company is currently PAUSED (Tech Support bypasses this)
    if (!isTechUser && user.prefix && user.prefix !== "PUBLIC" && user.prefix !== "DEMO") {
      try {
        const companyRow = await new Promise((resolve) => {
          asyncLocalStorage.run("public", () => {
            db.get("SELECT status, pause_schedule_start, pause_schedule_end FROM companies WHERE UPPER(prefix) = ?", [user.prefix.toUpperCase()], (e, row) => resolve(row));
          });
        });
        if (companyRow) {
          const now = new Date();
          let isPaused = companyRow.status === "PAUSED";
          if (companyRow.pause_schedule_start && new Date(companyRow.pause_schedule_start) <= now) {
            if (!companyRow.pause_schedule_end || new Date(companyRow.pause_schedule_end) > now) {
              isPaused = true;
            }
          }
          if (isPaused) {
            return res.status(403).json({ error: "This company portal is temporarily paused by Technical Support. Please contact your administrator." });
          }
        }
      } catch (_) {}
    }

    return db.asyncLocalStorage.run(targetSchema, () => {
      next();
    });
  });
};

// ── Archive API Routes ─────────────────────────────────────────────────────
// GET /api/archive/list — list all available PDF archives for this schema
app.get("/api/archive/list", authenticateToken, (req, res) => {
  try {
    const schema = getSchema();
    const archives = archiver.listArchives(schema);
    res.json({ success: true, archives });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// POST /api/archive/run — manually trigger archive (admin only)
// Body: { dryRun: true/false, ageDays: 21 }
app.post("/api/archive/run", authenticateToken, async (req, res) => {
  try {
    const role = (req.user && req.user.role ? req.user.role : "").toUpperCase();
    if (!["ADMIN", "SUPERADMIN", "SUPERVISOR", "OWNER"].includes(role)) {
      return res.status(403).json({ error: "Insufficient permissions to run archive." });
    }
    const dryRun = req.body.dryRun === true || req.body.dryRun === "true";
    const ageDays = parseInt(req.body.ageDays) || 21;
    const schema = getSchema();
    const result = await new Promise((resolve, reject) => {
      asyncLocalStorage.run(schema, async () => {
        try {
          const r = await archiver.archiveOldTransactions({
            ageDays,
            dryRun,
            archivedBy: req.user ? (req.user.name || req.user.username || "Admin") : "Admin"
          });
          resolve(r);
        } catch (e) {
          reject(e);
        }
      });
    });
    if (!dryRun && result.success && result.count > 0) {
      emitAndBust("transactions", "finance_summary", "transactions_list");
    }
    res.json(result);
  } catch (e) {
    console.error("[Archive API] Error:", e.message);
    res.status(500).json({ error: e.message });
  }
});

// GET /api/archive/download/:filename — serve a PDF archive file
app.get("/api/archive/download/:filename", authenticateToken, (req, res) => {
  try {
    const role = (req.user && req.user.role ? req.user.role : "").toUpperCase();
    if (!["ADMIN", "SUPERADMIN", "SUPERVISOR", "OWNER"].includes(role)) {
      return res.status(403).json({ error: "Insufficient permissions." });
    }
    const filename = path.basename(req.params.filename); // prevent path traversal
    if (!filename.endsWith(".pdf") || !filename.startsWith("archive_")) {
      return res.status(400).json({ error: "Invalid archive filename." });
    }
    const filePath = path.join(archiver.ARCHIVE_DIR, filename);
    if (!fs.existsSync(filePath)) {
      return res.status(404).json({ error: "Archive file not found." });
    }
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    fs.createReadStream(filePath).pipe(res);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ==== UNIFIED API ROUTES ====

// 1. Employee Management
app.get("/api/employees", authenticateToken, (req, res) => {
  const schema = getSchema();
  const cached = getCache(schema, "employees");
  if (cached) return res.json(cached);
  db.all(
    `SELECT id, first_name, last_name, email, username, role, department, salary, employee_code, photo_base64, profile_color, layout_type, created_at, is_active, COALESCE(is_suspended, 0) as is_suspended,
            (CASE WHEN password IS NOT NULL AND password != '' THEN 1 ELSE 0 END) as has_password,
            COALESCE(can_see_dashboard,0) as can_see_dashboard,
            COALESCE(can_see_hr,0) as can_see_hr,
            COALESCE(can_see_attendance,0) as can_see_attendance,
            COALESCE(can_see_sme,0) as can_see_sme,
            COALESCE(can_see_pos,0) as can_see_pos,
            COALESCE(can_see_secretary,0) as can_see_secretary,
            COALESCE(can_see_transport,0) as can_see_transport,
            COALESCE(can_see_hardware,0) as can_see_hardware,
            COALESCE(can_see_system_users,0) as can_see_system_users,
            COALESCE(can_see_schedules,0) as can_see_schedules
            FROM employees WHERE is_active = 1`,
    [],
    (err, rows) => {
      if (err) return res.status(500).json({ error: err.message });
      const result = { employees: rows };
      setCache(schema, "employees", result, 60); // 60s TTL
      res.json(result);
    },
  );
});


app.post("/api/verify-password", authenticateToken, (req, res) => {
  const { password } = req.body;
  if (!password) return res.status(400).json({ error: "Password required" });

  db.get(
    "SELECT password FROM employees WHERE id = ?",
    [req.user.id],
    async (err, user) => {
      if (err) return res.status(500).json({ error: "Database error" });
      if (!user || !user.password)
        return res.status(401).json({ error: "User not found" });

      const valid = await bcrypt.compare(password, user.password);
      if (!valid) return res.status(401).json({ error: "Incorrect password" });

      res.json({ success: true });
    },
  );
});

// Network thermal printer helper (text-based)
// The actual print path is handled by the ThermalPrinter module on the LAN.
// This endpoint is a pass-through: the frontend sends ESC/POS text lines here
// and the server forwards them to the configured printer IP.
app.post("/api/print-receipt", authenticateToken, (req, res) => {
  const { text } = req.body;
  if (!text) return res.status(400).json({ error: "No receipt text provided" });
  try {
    // Build an ESC/POS buffer from the provided text lines and send to printer.
    const lines = receiptTextToLines(text);
    printViaNetwork(lines)
      .then(() => res.json({ success: true, message: "Receipt sent to printer." }))
      .catch((e) => {
        console.error("[print-receipt] Network print error:", e.message);
        res.status(500).json({ error: "Printer unreachable: " + e.message });
      });
  } catch (e) {
    console.error("[print-receipt] Error:", e);
    res.status(500).json({ error: "Failed to print receipt" });
  }
});

// --- PUSH NOTIFICATIONS ---
app.post("/api/push/subscribe", authenticateToken, async (req, res) => {
  try {
    const schema = getSchema();
    await push.saveSubscription(req.user.id, req.body, schema);
    res.status(201).json({});
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
app.post("/api/login", async (req, res) => {
  let { username, email, password } = req.body;
  const emailInput = (email || username || "").trim().toLowerCase();

  // Rate limit on login removed per user request (prevents 15 minute lockouts)

  // ── TECH / MASTER LOGIN (Super Admin) ──────────────────────────────
  if (emailInput === "jomishtechhub@gmail.com" || emailInput === "tech" || emailInput === "techsupport") {
    // Check DB tech users
    let isTech = false;
    let techName = "System Technician";
    let prefix = "PUBLIC";

    try {
      const techUser = await new Promise((resolve, reject) => {
        asyncLocalStorage.run("public", () => {
          db.get("SELECT * FROM tech_users WHERE username = ? OR username = 'tech'", [emailInput], (err, row) => {
            if (err) reject(err); else resolve(row);
          });
        });
      });
      if (techUser) {
        isTech = await bcrypt.compare(password, techUser.password);
        if (isTech) techName = techUser.username;
      }
    } catch (e) { /* ignore */ }

    // NOTE: Plaintext fallback password removed for security.
    // Tech login now requires a valid bcrypt-hashed entry in the tech_users table.
    // The tech_users table is seeded at startup if empty (see initDb startup block).

    if (isTech) {
      const techPerms = {
        can_see_register: 1, can_see_orders: 1, can_see_pending: 1, can_see_customer: 1, can_see_inventory: 1, can_see_shift: 1, can_see_returns: 1, can_see_settings: 1, can_see_dashboard: 1, can_see_tech: 1,
        can_see_invoice: 1, can_see_kitchen: 1, can_see_debtors: 1, can_see_creditors: 1, can_see_transactions: 1, can_see_finance: 1,
        can_sell: 1, can_add_order: 1, can_add_inventory: 1, can_reduce_inventory: 1, can_view_inventory: 1, can_manage_prices: 1, can_give_discount: 1, can_void_orders: 1, can_process_returns: 1, can_manage_shifts: 1, can_manage_users: 1, can_edit_settings: 1, can_manage_categories: 1, can_manage_invoices: 1, can_manage_kitchen: 1, can_manage_debtors: 1, can_manage_creditors: 1
      };
      const token = jwt.sign(
        { id: 9999, role: "TECH", name: techName, permissions: techPerms, prefix },
        JWT_SECRET,
        { expiresIn: "30d" }
      );
      const isHttps = req.secure || req.headers["x-forwarded-proto"] === "https";
      res.cookie("jomish_auth", token, { httpOnly: true, secure: isHttps, sameSite: "lax", maxAge: 30 * 24 * 60 * 60 * 1000 });
      return res.json({ token, role: "TECH", name: techName, permissions: techPerms, user_id: 9999, prefix });
    }
    return res.status(401).json({ error: "Invalid tech credentials" });
  }

  // ── DETERMINE WHICH SCHEMA(S) TO SEARCH ──────────────────────────────────────
  // If the username looks like a company-prefixed ID (e.g. ABC001, XYZ0023),
  // search ONLY that company's schema — this is the core of multi-tenant isolation.
  const usernameRaw = (email || username || "").trim();
  const prefixMatch  = usernameRaw.match(/^([A-Za-z]{2,8})\d+$/);
  const prefixFromUsername = prefixMatch ? prefixMatch[1].toUpperCase() : null;

  let schemasToCheck = [];

  if (prefixFromUsername) {
    // Direct lookup: only check the specific company schema
    const directSchema = "t_" + prefixFromUsername.toLowerCase();
    schemasToCheck = [{ prefix: prefixFromUsername, schema: directSchema, status: "ACTIVE" }];
  } else {
    // Email-based: check all registered company schemas, then demo/public fallback
    let companies = [];
    try {
      companies = await new Promise((resolve, reject) => {
        asyncLocalStorage.run("public", () => {
          db.all("SELECT * FROM companies ORDER BY created_at DESC", [], (err, rows) => {
            if (err) {
              console.warn("[LOGIN] Could not query companies table:", err.message);
              resolve([]);
            } else {
              resolve(rows || []);
            }
          });
        });
      });
    } catch (e) {
      console.error(e);
    }
    schemasToCheck = [
      ...companies.map(c => ({ prefix: c.prefix, schema: "t_" + (c.prefix || "").toLowerCase(), status: c.status || "ACTIVE" })),
      { prefix: "DEMO",   schema: "demo"   },
      { prefix: "PUBLIC", schema: "public" },
    ];
  }

  // 2. Search schema(s) for the user (by email OR username)
  let foundUser = null;
  let foundPrefix = null;
  let foundSchemaName = null;

  for (const entry of schemasToCheck) {
    if (entry.status === "PAUSED") continue;

    try {
      const user = await new Promise((resolve, reject) => {
        asyncLocalStorage.run(entry.schema, () => {
          db.get(
            `SELECT id, first_name, last_name, email, username, password, role, is_active,
              COALESCE(is_suspended, 0) as is_suspended,
              can_see_dashboard, can_see_hr, can_see_attendance, can_see_sme, can_see_pos,
              can_see_secretary, can_see_transport, can_see_hardware, can_see_system_users, can_see_schedules
             FROM employees WHERE LOWER(email) = ? OR LOWER(username) = ?`,
            [emailInput, emailInput],
            (err, row) => {
              if (err) resolve(null); else resolve(row);
            }
          );
        });
      });
      if (user) {
        foundUser       = user;
        foundPrefix     = entry.prefix;
        foundSchemaName = entry.schema;
        break;
      }
    } catch (e) { continue; }
  }

  if (!foundUser) {
    return res.status(401).json({ error: "Invalid credentials" });
  }

  // 3. Authenticate
  if (foundUser.is_active === 0) {
    return res.status(403).json({ error: "Account terminated. Access permanently revoked. Contact HR." });
  }
  if (foundUser.is_suspended === 1) {
    return res.status(403).json({ error: "Account suspended. Contact your HR manager to restore access." });
  }
  if (!foundUser.password) {
    return res.status(401).json({ error: "Invalid credentials" });
  }

  const isMatch = await bcrypt.compare(password, foundUser.password);
  if (!isMatch) {
    return res.status(401).json({ error: "Invalid credentials" });
  }

  function COALESCE(v, def) { return v !== null && v !== undefined ? v : def; }

  // Load custom role permissions from roles_config if available
  let roleConfig = null;
  try {
    roleConfig = await new Promise((resolve) => {
      asyncLocalStorage.run(foundSchemaName, () => {
        db.get("SELECT * FROM roles_config WHERE role_name = ?", [foundUser.role], (err, row) => resolve(row || null));
      });
    });
  } catch (_) {}

  // Load company branding & enabled tabs
  let companyMeta = null;
  try {
    companyMeta = await new Promise((resolve) => {
      asyncLocalStorage.run("public", () => {
        db.get("SELECT * FROM companies WHERE UPPER(prefix) = ?", [String(foundPrefix || '').toUpperCase()], (err, row) => resolve(row || null));
      });
    });
  } catch (_) {}

  const permissions = {
    // POS Navigation Tabs
    can_see_register: COALESCE(foundUser.can_see_register, (roleConfig ? roleConfig.can_see_register : 1)),
    can_see_orders: COALESCE(foundUser.can_see_orders, (roleConfig ? roleConfig.can_see_orders : 1)),
    can_see_pending: COALESCE(foundUser.can_see_pending, (roleConfig ? roleConfig.can_see_pending : 0)),
    can_see_customer: COALESCE(foundUser.can_see_customer, (roleConfig ? roleConfig.can_see_customer : 1)),
    can_see_inventory: COALESCE(foundUser.can_see_inventory, (roleConfig ? roleConfig.can_see_inventory : 0)),
    can_see_shift: COALESCE(foundUser.can_see_shift, (roleConfig ? roleConfig.can_see_shift : 1)),
    can_see_returns: COALESCE(foundUser.can_see_returns, (roleConfig ? roleConfig.can_see_returns : 0)),
    can_see_settings: COALESCE(foundUser.can_see_settings, (roleConfig ? roleConfig.can_see_settings : 0)),
    can_see_dashboard: COALESCE(foundUser.can_see_dashboard, (roleConfig ? roleConfig.can_see_dashboard : 0)),
    can_see_invoice: COALESCE(foundUser.can_see_invoice, (roleConfig ? roleConfig.can_see_invoice : 1)),
    can_see_kitchen: COALESCE(foundUser.can_see_kitchen, (roleConfig ? roleConfig.can_see_kitchen : 1)),
    can_see_debtors: COALESCE(foundUser.can_see_debtors, (roleConfig ? roleConfig.can_see_debtors : 1)),
    can_see_creditors: COALESCE(foundUser.can_see_creditors, (roleConfig ? roleConfig.can_see_creditors : 1)),
    can_see_transactions: COALESCE(foundUser.can_see_transactions, (roleConfig ? roleConfig.can_see_transactions : 1)),
    can_see_finance: COALESCE(foundUser.can_see_finance, (roleConfig ? roleConfig.can_see_finance : 1)),

    // Granular Actions
    can_sell: COALESCE(foundUser.can_sell, (roleConfig ? roleConfig.can_sell : 1)),
    can_add_order: COALESCE(foundUser.can_add_order, (roleConfig ? roleConfig.can_add_order : 1)),
    can_add_inventory: COALESCE(foundUser.can_add_inventory, (roleConfig ? roleConfig.can_add_inventory : 0)),
    can_reduce_inventory: COALESCE(foundUser.can_reduce_inventory, (roleConfig ? roleConfig.can_reduce_inventory : 0)),
    can_view_inventory: COALESCE(foundUser.can_view_inventory, (roleConfig ? roleConfig.can_view_inventory : 0)),
    can_manage_prices: COALESCE(foundUser.can_manage_prices, (roleConfig ? roleConfig.can_manage_prices : 0)),
    can_give_discount: COALESCE(foundUser.can_give_discount, (roleConfig ? roleConfig.can_give_discount : 0)),
    can_void_orders: COALESCE(foundUser.can_void_orders, (roleConfig ? roleConfig.can_void_orders : 0)),
    can_process_returns: COALESCE(foundUser.can_process_returns, (roleConfig ? roleConfig.can_process_returns : 0)),
    can_manage_shifts: COALESCE(foundUser.can_manage_shifts, (roleConfig ? roleConfig.can_manage_shifts : 0)),
    can_manage_users: COALESCE(foundUser.can_manage_users, (roleConfig ? roleConfig.can_manage_users : 0)),
    can_edit_settings: COALESCE(foundUser.can_edit_settings, (roleConfig ? roleConfig.can_edit_settings : 0)),
    can_manage_categories: COALESCE(foundUser.can_manage_categories, (roleConfig ? roleConfig.can_manage_categories : 0)),
    can_manage_invoices: COALESCE(foundUser.can_manage_invoices, (roleConfig ? roleConfig.can_manage_invoices : 0)),
    can_manage_kitchen: COALESCE(foundUser.can_manage_kitchen, (roleConfig ? roleConfig.can_manage_kitchen : 1)),
    can_manage_debtors: COALESCE(foundUser.can_manage_debtors, (roleConfig ? roleConfig.can_manage_debtors : 0)),
    can_manage_creditors: COALESCE(foundUser.can_manage_creditors, (roleConfig ? roleConfig.can_manage_creditors : 0)),

    // Legacy module fallbacks
    can_see_hr: COALESCE(foundUser.can_see_hr, 0),
    can_see_attendance: COALESCE(foundUser.can_see_attendance, 1),
    can_see_sme: COALESCE(foundUser.can_see_sme, 0),
    can_see_pos: 1
  };

  let enabledTabs = ["register", "orders", "customer", "inventory", "shift", "returns", "invoice", "debtors", "creditors", "transactions", "finance", "settings"];
  if (companyMeta && companyMeta.enabled_tabs) {
    try {
      enabledTabs = typeof companyMeta.enabled_tabs === "string" ? JSON.parse(companyMeta.enabled_tabs) : companyMeta.enabled_tabs;
    } catch (_) {}
  }
  const coreTabs = ["invoice", "debtors", "creditors", "transactions", "finance"];
  coreTabs.forEach(t => {
    if (!enabledTabs.includes(t)) enabledTabs.push(t);
  });

  const token = jwt.sign(
    {
      id: foundUser.id,
      role: foundUser.role,
      name: `${foundUser.first_name} ${foundUser.last_name}`,
      permissions,
      prefix: foundPrefix,
      company_name: companyMeta ? companyMeta.name : foundPrefix
    },
    JWT_SECRET,
    { expiresIn: "30d" }
  );
  const isHttps = req.secure || req.headers["x-forwarded-proto"] === "https";
  res.cookie("jomish_auth", token, { httpOnly: true, secure: isHttps, sameSite: "lax", maxAge: 30 * 24 * 60 * 60 * 1000 });
  return res.json({
    token,
    role: foundUser.role,
    name: `${foundUser.first_name} ${foundUser.last_name}`,
    permissions,
    user_id: foundUser.id,
    prefix: foundPrefix,
    company: companyMeta ? {
      name: companyMeta.name,
      prefix: companyMeta.prefix,
      business_type: companyMeta.business_type,
      location: companyMeta.location,
      currency: companyMeta.currency || "Sh",
      logo_url: companyMeta.logo_url,
      theme_color: companyMeta.theme_color,
      theme_accent: companyMeta.theme_accent,
      theme_sidebar: companyMeta.theme_sidebar,
      enabled_tabs: enabledTabs
    } : null
  });
});




app.post("/api/logout", (req, res) => {
  res.clearCookie("jomish_auth");
  res.json({ message: "Logged out" });
});

app.get("/api/verify", authenticateToken, (req, res) => {
  res.json({ valid: true, user: req.user });
});

// ==== SYSTEM INITIALIZATION & TECH HUB (New Business Onboarding) ====
app.get("/api/system/companies", authenticateToken, (req, res) => {
  // Return all companies from the master registry — TECH-only
  const isTech = req.user && (req.user.role === "TECH" || req.user.role === "Tech" || req.user.name === "System Technician");
  if (!isTech) return res.status(403).json({ error: "Forbidden: Tech Support access required." });
  asyncLocalStorage.run("public", () => {
    db.all(
      "SELECT * FROM companies ORDER BY created_at DESC",
      [],
      (err, rows) => {
        if (err) {
          if (err.message && err.message.includes("no such table")) {
            return res.json({ companies: [] });
          }
          return res.status(500).json({ error: err.message });
        }
        res.json({ companies: rows || [] });
      },
    );
  });
});

app.patch(
  "/api/system/companies/:prefix/status",
  authenticateToken,
  (req, res) => {
    const isTech = req.user.role === "TECH" || req.user.role === "Tech" || req.user.name === "System Technician";
    if (!isTech) return res.status(403).json({ error: "Forbidden: Tech Support Super Admin access required." });
    const { status } = req.body;
    if (status !== "ACTIVE" && status !== "PAUSED")
      return res.status(400).json({ error: "Invalid status: must be ACTIVE or PAUSED" });
    const prefix = req.params.prefix.toUpperCase();
    asyncLocalStorage.run("public", () => {
      db.run(
        "UPDATE companies SET status = ?, pause_schedule_start = NULL, pause_schedule_end = NULL WHERE prefix = ?",
        [status, prefix],
        function (err) {
          if (err) return res.status(500).json({ error: err.message });
          res.json({
            message: `Company ${prefix} is now ${status}`,
            status
          });
        },
      );
    });
  },
);

// Schedule pause / auto unpause
app.post(
  "/api/system/companies/:prefix/schedule-pause",
  authenticateToken,
  (req, res) => {
    const isTech = req.user.role === "TECH" || req.user.role === "Tech" || req.user.name === "System Technician";
    if (!isTech) return res.status(403).json({ error: "Forbidden: Tech Support Super Admin access required." });
    const { pause_schedule_start, pause_schedule_end, immediate } = req.body;
    const prefix = req.params.prefix.toUpperCase();

    const newStatus = immediate ? "PAUSED" : "ACTIVE";

    asyncLocalStorage.run("public", () => {
      db.run(
        `UPDATE companies SET 
          status = ?, 
          pause_schedule_start = ?, 
          pause_schedule_end = ? 
         WHERE prefix = ?`,
        [newStatus, pause_schedule_start || null, pause_schedule_end || null, prefix],
        function (err) {
          if (err) return res.status(500).json({ error: err.message });
          res.json({
            message: `Schedule updated for company ${prefix}`,
            status: newStatus,
            pause_schedule_start,
            pause_schedule_end
          });
        }
      );
    });
  }
);

// Update company metadata, branding, tabs, colors
app.put(
  "/api/system/companies/:prefix",
  authenticateToken,
  (req, res) => {
    const isTech = req.user.role === "TECH" || req.user.role === "Tech" || req.user.name === "System Technician";
    if (!isTech) return res.status(403).json({ error: "Forbidden: Tech Support Super Admin access required." });
    const prefix = req.params.prefix.toUpperCase();
    const {
      name,
      business_type,
      location,
      logo_url,
      currency,
      theme_color,
      theme_accent,
      theme_sidebar,
      enabled_tabs
    } = req.body;

    const tabsJson = Array.isArray(enabled_tabs) ? JSON.stringify(enabled_tabs) : (enabled_tabs || '["register","orders","customer","inventory","shift","returns","settings"]');

    asyncLocalStorage.run("public", () => {
      db.run(
        `UPDATE companies SET 
          name = COALESCE(?, name),
          business_type = COALESCE(?, business_type),
          location = COALESCE(?, location),
          logo_url = COALESCE(?, logo_url),
          currency = COALESCE(?, currency),
          theme_color = COALESCE(?, theme_color),
          theme_accent = COALESCE(?, theme_accent),
          theme_sidebar = COALESCE(?, theme_sidebar),
          enabled_tabs = COALESCE(?, enabled_tabs)
         WHERE prefix = ?`,
        [name, business_type, location, logo_url, currency, theme_color, theme_accent, theme_sidebar, tabsJson, prefix],
        function (err) {
          if (err) return res.status(500).json({ error: err.message });
          res.json({ message: `Company ${prefix} settings saved successfully.` });
        }
      );
    });
  }
);

// View and configure roles for a specific company from Tech Support Super Admin
app.get(
  "/api/system/companies/:prefix/roles",
  authenticateToken,
  (req, res) => {
    const isTech = req.user.role === "TECH" || req.user.role === "Tech" || req.user.name === "System Technician";
    if (!isTech) return res.status(403).json({ error: "Forbidden: Tech Support Super Admin access required." });
    const prefix = req.params.prefix.toLowerCase();
    const schema = `t_${prefix}`;

    asyncLocalStorage.run(schema, () => {
      db.all("SELECT * FROM roles_config ORDER BY role_name ASC", [], (err, rows) => {
        if (err) return res.status(500).json({ error: err.message });
        res.json({ roles: rows || [] });
      });
    });
  }
);

// Create or update a custom role for a specific company from Tech Support
app.post(
  "/api/system/companies/:prefix/roles",
  authenticateToken,
  (req, res) => {
    const isTech = req.user.role === "TECH" || req.user.role === "Tech" || req.user.name === "System Technician";
    if (!isTech) return res.status(403).json({ error: "Forbidden: Tech Support Super Admin access required." });
    const prefix = req.params.prefix.toLowerCase();
    const schema = `t_${prefix}`;
    const {
      role_name,
      can_see_register,
      can_see_orders,
      can_see_pending,
      can_see_customer,
      can_see_inventory,
      can_see_shift,
      can_see_returns,
      can_see_settings,
      can_see_dashboard,
      can_see_invoice,
      can_see_kitchen,
      can_see_debtors,
      can_see_creditors,
      can_sell,
      can_add_order,
      can_add_inventory,
      can_reduce_inventory,
      can_view_inventory,
      can_manage_prices,
      can_give_discount,
      can_void_orders,
      can_process_returns,
      can_manage_shifts,
      can_manage_users,
      can_edit_settings,
      can_manage_categories,
      can_manage_invoices,
      can_manage_kitchen,
      can_manage_debtors,
      can_manage_creditors
    } = req.body;

    if (!role_name || !role_name.trim()) {
      return res.status(400).json({ error: "Role name is required." });
    }

    asyncLocalStorage.run(schema, () => {
      db.run(
        `INSERT INTO roles_config (
          role_name, can_see_register, can_see_orders, can_see_pending, can_see_customer,
          can_see_inventory, can_see_shift, can_see_returns, can_see_settings, can_see_dashboard,
          can_see_invoice, can_see_kitchen, can_see_debtors, can_see_creditors,
          can_sell, can_add_order, can_add_inventory, can_reduce_inventory, can_view_inventory, can_manage_prices, can_give_discount,
          can_void_orders, can_process_returns, can_manage_shifts, can_manage_users, can_edit_settings, can_manage_categories,
          can_manage_invoices, can_manage_kitchen, can_manage_debtors, can_manage_creditors
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(role_name) DO UPDATE SET
          can_see_register=excluded.can_see_register,
          can_see_orders=excluded.can_see_orders,
          can_see_pending=excluded.can_see_pending,
          can_see_customer=excluded.can_see_customer,
          can_see_inventory=excluded.can_see_inventory,
          can_see_shift=excluded.can_see_shift,
          can_see_returns=excluded.can_see_returns,
          can_see_settings=excluded.can_see_settings,
          can_see_dashboard=excluded.can_see_dashboard,
          can_see_invoice=excluded.can_see_invoice,
          can_see_kitchen=excluded.can_see_kitchen,
          can_see_debtors=excluded.can_see_debtors,
          can_see_creditors=excluded.can_see_creditors,
          can_sell=excluded.can_sell,
          can_add_order=excluded.can_add_order,
          can_add_inventory=excluded.can_add_inventory,
          can_reduce_inventory=excluded.can_reduce_inventory,
          can_view_inventory=excluded.can_view_inventory,
          can_manage_prices=excluded.can_manage_prices,
          can_give_discount=excluded.can_give_discount,
          can_void_orders=excluded.can_void_orders,
          can_process_returns=excluded.can_process_returns,
          can_manage_shifts=excluded.can_manage_shifts,
          can_manage_users=excluded.can_manage_users,
          can_edit_settings=excluded.can_edit_settings,
          can_manage_categories=excluded.can_manage_categories,
          can_manage_invoices=excluded.can_manage_invoices,
          can_manage_kitchen=excluded.can_manage_kitchen,
          can_manage_debtors=excluded.can_manage_debtors,
          can_manage_creditors=excluded.can_manage_creditors`,
        [
          role_name.trim(),
          can_see_register !== undefined ? can_see_register : 1,
          can_see_orders !== undefined ? can_see_orders : 1,
          can_see_pending !== undefined ? can_see_pending : 0,
          can_see_customer !== undefined ? can_see_customer : 1,
          can_see_inventory !== undefined ? can_see_inventory : 0,
          can_see_shift !== undefined ? can_see_shift : 1,
          can_see_returns !== undefined ? can_see_returns : 0,
          can_see_settings !== undefined ? can_see_settings : 0,
          can_see_dashboard !== undefined ? can_see_dashboard : 0,
          can_see_invoice !== undefined ? can_see_invoice : 1,
          can_see_kitchen !== undefined ? can_see_kitchen : 1,
          can_see_debtors !== undefined ? can_see_debtors : 1,
          can_see_creditors !== undefined ? can_see_creditors : 1,
          can_sell !== undefined ? can_sell : 1,
          can_add_order !== undefined ? can_add_order : 1,
          can_add_inventory !== undefined ? can_add_inventory : 0,
          can_reduce_inventory !== undefined ? can_reduce_inventory : 0,
          can_view_inventory !== undefined ? can_view_inventory : 0,
          can_manage_prices !== undefined ? can_manage_prices : 0,
          can_give_discount !== undefined ? can_give_discount : 0,
          can_void_orders !== undefined ? can_void_orders : 0,
          can_process_returns !== undefined ? can_process_returns : 0,
          can_manage_shifts !== undefined ? can_manage_shifts : 0,
          can_manage_users !== undefined ? can_manage_users : 0,
          can_edit_settings !== undefined ? can_edit_settings : 0,
          can_manage_categories !== undefined ? can_manage_categories : 0,
          can_manage_invoices !== undefined ? can_manage_invoices : 0,
          can_manage_kitchen !== undefined ? can_manage_kitchen : 1,
          can_manage_debtors !== undefined ? can_manage_debtors : 0,
          can_manage_creditors !== undefined ? can_manage_creditors : 0
        ],
        function(err) {
          if (err) return res.status(500).json({ error: err.message });
          res.json({ message: `Role '${role_name}' configured successfully for company ${prefix.toUpperCase()}` });
        }
      );
    });
  }
);

app.delete("/api/system/companies/:prefix", authenticateToken, async (req, res) => {
  if (req.user.name !== "System Technician")
    return res.status(403).json({ error: "Forbidden" });
  
  const prefix = req.params.prefix.toUpperCase();
  const schemaName = `t_${prefix.toLowerCase()}`;

  try {
    if (db.pool) {
      // Postgres: use acquireClientWithRetry to safely acquire and clean up connection
      const client = await (db.acquireClientWithRetry ? db.acquireClientWithRetry() : db.pool.connect());
      try {
        await client.query("BEGIN");
        await client.query(`SET search_path TO public`);
        await client.query("DELETE FROM companies WHERE prefix = $1", [prefix]);
        await client.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
        await client.query("COMMIT");
        res.json({ message: `Company ${prefix} deleted.` });
      } catch (e) {
        await client.query("ROLLBACK").catch(() => {});
        console.error("[DELETE COMPANY] Failed:", e.message);
        res.status(500).json({ error: "Failed to delete company: " + e.message });
      } finally {
        client.release();
      }
    } else {
      // SQLite: delete database file
      await new Promise((resolve, reject) => {
        asyncLocalStorage.run("public", () => {
          db.run("DELETE FROM companies WHERE prefix = ?", [prefix], (err) => {
            if (err) return reject(err);
            resolve();
          });
        });
      });
      const dbPath = path.join(process.cwd(), 'data', `jomish_t${prefix.toLowerCase()}.db`);
      try {
        if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
        if (fs.existsSync(dbPath + '-wal')) fs.unlinkSync(dbPath + '-wal');
        if (fs.existsSync(dbPath + '-shm')) fs.unlinkSync(dbPath + '-shm');
      } catch (e) {
        console.error(`Failed to delete SQLite file for ${prefix}:`, e.message);
      }
      res.json({ message: `Company ${prefix} deleted.` });
    }
  } catch (err) {
    console.error("[DELETE COMPANY] Error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/system/init-status", (req, res) => {
  // For backwards compatibility with frontend: just return true if at least one company exists.
  asyncLocalStorage.run("public", () => {
    db.get("SELECT COUNT(*) as count FROM companies", [], (err, row) => {
      res.json({ initialized: row && row.count > 0 });
    });
  });
});

// Initialize a fresh database schema for a new company
// Called by Tech Support when onboarding a new company
app.post("/api/system/initialize", authenticateToken, async (req, res) => {
  const {
    company_prefix,
    company_name,
    tech_password,
    business_type,
    location,
    logo_url,
    currency,
    theme_color,
    theme_accent,
    theme_sidebar,
    enabled_tabs,
    admin_name,
    admin_email,
    admin_password,
    custom_roles
  } = req.body;

  // Validate tech support access — must be an authenticated TECH-role user.
  // Plaintext tech_password fallback has been removed for security.
  const isTechUser = req.user && (req.user.role === "TECH" || req.user.role === "Tech" || req.user.name === "System Technician");
  if (!isTechUser) {
    return res.status(403).json({ error: "Forbidden: Tech Support access required." });
  }
  if (!company_prefix || !company_name) {
    return res
      .status(400)
      .json({ error: "Company prefix and name are required." });
  }

  // Sanitize prefix: uppercase, letters only, max 8 chars
  const prefix = company_prefix
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "")
    .substring(0, 8);
  if (!prefix)
    return res
      .status(400)
      .json({ error: "Invalid company prefix. Use letters and numbers only." });

  try {
    // 1. Create company schema and run migrations
    await db.createCompanySchema(prefix);

    const bizType = business_type || "supermarket";
    const loc = location || "Kampala, Uganda";
    const logo = logo_url || "";
    const curr = currency || "Sh";
    const colPrimary = theme_color || (bizType === "supermarket" ? "#10b981" : "#0284c7");
    const colAccent = theme_accent || "#f59e0b";
    const colSidebar = theme_sidebar || "#0f172a";

    // Dynamic tabs: if supermarket and not specified, omit 'pending'
    let tabs = enabled_tabs;
    if (!tabs || !Array.isArray(tabs)) {
      if (bizType === "supermarket") {
        tabs = ["register", "orders", "customer", "inventory", "shift", "returns", "settings"];
      } else {
        tabs = ["register", "orders", "pending", "customer", "inventory", "shift", "returns", "settings"];
      }
    }
    const tabsJson = JSON.stringify(tabs);

    // 2. Register in public schema
    await new Promise((resolve, reject) => {
      asyncLocalStorage.run("public", () => {
        db.run(
          `CREATE TABLE IF NOT EXISTS companies (
                    id SERIAL PRIMARY KEY,
                    prefix TEXT UNIQUE,
                    name TEXT,
                    status TEXT DEFAULT 'ACTIVE',
                    business_type TEXT DEFAULT 'supermarket',
                    location TEXT DEFAULT 'Kampala, Uganda',
                    logo_url TEXT DEFAULT '',
                    currency TEXT DEFAULT 'Sh',
                    theme_color TEXT DEFAULT '#2563eb',
                    theme_accent TEXT DEFAULT '#f59e0b',
                    theme_sidebar TEXT DEFAULT '#0f172a',
                    enabled_tabs TEXT DEFAULT '["register","orders","customer","inventory","shift","returns","settings"]',
                    pause_schedule_start TIMESTAMP,
                    pause_schedule_end TIMESTAMP,
                    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
                )`,
          [],
          () => {
            db.run(
              `INSERT INTO companies (
                prefix, name, status, business_type, location, logo_url, currency, theme_color, theme_accent, theme_sidebar, enabled_tabs
              ) VALUES (?, ?, 'ACTIVE', ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(prefix) DO UPDATE SET
                name=excluded.name,
                business_type=excluded.business_type,
                location=excluded.location,
                logo_url=excluded.logo_url,
                currency=excluded.currency,
                theme_color=excluded.theme_color,
                theme_accent=excluded.theme_accent,
                theme_sidebar=excluded.theme_sidebar,
                enabled_tabs=excluded.enabled_tabs`,
              [prefix, company_name, bizType, loc, logo, curr, colPrimary, colAccent, colSidebar, tabsJson],
              (err) => {
                if (err && !err.message.includes("UNIQUE")) return reject(err);
                resolve();
              },
            );
          },
        );
      });
    });

    // 3. Provision the first tech/admin user and custom roles in the new tenant schema
    const schemaName = "t_" + prefix.toLowerCase();
    asyncLocalStorage.run(schemaName, async () => {
      try {
        const adminFullName = (admin_name || "Manager").trim();
        const techUserId = `${prefix}001`;
        const defaultPassword = admin_password || "123456";
        const hashedPassword = await bcrypt.hash(defaultPassword, 10);
        const emailToSave = (admin_email || `admin@${prefix.toLowerCase()}.pos`).toLowerCase().trim();

        // Create or update the Admin employee (Idempotent to avoid duplicate username errors on retry)
        await new Promise((resolve, reject) => {
          db.run(
            `INSERT INTO employees (first_name, last_name, email, username, role, department, salary, password, employee_code, is_active,
              can_see_register, can_see_orders, can_see_pending, can_see_customer, can_see_inventory, can_see_shift, can_see_returns, can_see_settings, can_see_dashboard,
              can_see_invoice, can_see_kitchen, can_see_debtors, can_see_creditors,
              can_sell, can_add_order, can_add_inventory, can_reduce_inventory, can_view_inventory, can_manage_prices, can_give_discount, can_void_orders, can_process_returns, can_manage_shifts, can_manage_users, can_edit_settings, can_manage_categories,
              can_manage_invoices, can_manage_kitchen, can_manage_debtors, can_manage_creditors
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1)
            ON CONFLICT (username) DO UPDATE SET
              first_name = excluded.first_name,
              last_name = excluded.last_name,
              email = excluded.email,
              password = excluded.password,
              role = excluded.role,
              is_active = 1`,
            [
              adminFullName.split(" ")[0] || "Admin",
              adminFullName.split(" ").slice(1).join(" ") || "User",
              emailToSave,
              techUserId,
              "Manager",
              "Management",
              0,
              hashedPassword,
              techUserId,
            ],
            function (insertErr) {
              if (insertErr) return reject(insertErr);
              resolve();
            }
          );
        });

        // Seed Custom Typed Roles (No Hardcoded Roles!)
        let rolesToSeed = [];
        if (Array.isArray(custom_roles) && custom_roles.length > 0) {
          rolesToSeed = custom_roles;
        } else {
          // Provide realistic configurable roles matching the requested scenario:
          // Manager, Supervisor, Cashier, Attendants, Waiter
          rolesToSeed = [
            {
              role_name: "Manager",
              can_see_register: 1, can_see_orders: 1, can_see_pending: tabs.includes("pending") ? 1 : 0, can_see_customer: 1, can_see_inventory: 1, can_see_shift: 1, can_see_returns: 1, can_see_settings: 1, can_see_dashboard: 1,
              can_see_invoice: 1, can_see_kitchen: 1, can_see_debtors: 1, can_see_creditors: 1, can_see_transactions: 1, can_see_finance: 1,
              can_sell: 1, can_add_order: 1, can_add_inventory: 1, can_reduce_inventory: 1, can_view_inventory: 1, can_manage_prices: 1, can_give_discount: 1, can_void_orders: 1, can_process_returns: 1, can_manage_shifts: 1, can_manage_users: 1, can_edit_settings: 1, can_manage_categories: 1,
              can_manage_invoices: 1, can_manage_kitchen: 1, can_manage_debtors: 1, can_manage_creditors: 1
            },
            {
              role_name: "Supervisor",
              can_see_register: 1, can_see_orders: 1, can_see_pending: tabs.includes("pending") ? 1 : 0, can_see_customer: 1, can_see_inventory: 1, can_see_shift: 1, can_see_returns: 1, can_see_settings: 0, can_see_dashboard: 0,
              can_see_invoice: 1, can_see_kitchen: 1, can_see_debtors: 1, can_see_creditors: 1, can_see_transactions: 1, can_see_finance: 0,
              can_sell: 1, can_add_order: 1, can_add_inventory: 0, can_reduce_inventory: 0, can_view_inventory: 1, can_manage_prices: 0, can_give_discount: 1, can_void_orders: 1, can_process_returns: 1, can_manage_shifts: 1, can_manage_users: 0, can_edit_settings: 0, can_manage_categories: 0,
              can_manage_invoices: 1, can_manage_kitchen: 1, can_manage_debtors: 1, can_manage_creditors: 0
            },
            {
              role_name: "Cashier",
              can_see_register: 1, can_see_orders: 1, can_see_pending: 0, can_see_customer: 1, can_see_inventory: 0, can_see_shift: 1, can_see_returns: 0, can_see_settings: 0, can_see_dashboard: 0,
              can_see_invoice: 1, can_see_kitchen: 0, can_see_debtors: 1, can_see_creditors: 0, can_see_transactions: 1, can_see_finance: 0,
              can_sell: 1, can_add_order: 1, can_add_inventory: 0, can_reduce_inventory: 0, can_view_inventory: 0, can_manage_prices: 0, can_give_discount: 0, can_void_orders: 0, can_process_returns: 0, can_manage_shifts: 1, can_manage_users: 0, can_edit_settings: 0, can_manage_categories: 0,
              can_manage_invoices: 0, can_manage_kitchen: 0, can_manage_debtors: 0, can_manage_creditors: 0
            },
            {
              role_name: "Attendants",
              can_see_register: 1, can_see_orders: 0, can_see_pending: 0, can_see_customer: 1, can_see_inventory: 0, can_see_shift: 0, can_see_returns: 0, can_see_settings: 0, can_see_dashboard: 0,
              can_see_invoice: 0, can_see_kitchen: 0, can_see_debtors: 0, can_see_creditors: 0, can_see_transactions: 0, can_see_finance: 0,
              can_sell: 1, can_add_order: 1, can_add_inventory: 0, can_reduce_inventory: 0, can_view_inventory: 0, can_manage_prices: 0, can_give_discount: 0, can_void_orders: 0, can_process_returns: 0, can_manage_shifts: 0, can_manage_users: 0, can_edit_settings: 0, can_manage_categories: 0,
              can_manage_invoices: 0, can_manage_kitchen: 0, can_manage_debtors: 0, can_manage_creditors: 0
            },
            {
              role_name: "Waiter",
              can_see_register: 1, can_see_orders: 1, can_see_pending: 1, can_see_customer: 0, can_see_inventory: 0, can_see_shift: 0, can_see_returns: 0, can_see_settings: 0, can_see_dashboard: 0,
              can_see_invoice: 0, can_see_kitchen: 1, can_see_debtors: 0, can_see_creditors: 0, can_see_transactions: 0, can_see_finance: 0,
              can_sell: 0, can_add_order: 1, can_add_inventory: 0, can_reduce_inventory: 0, can_view_inventory: 0, can_manage_prices: 0, can_give_discount: 0, can_void_orders: 0, can_process_returns: 0, can_manage_shifts: 0, can_manage_users: 0, can_edit_settings: 0, can_manage_categories: 0,
              can_manage_invoices: 0, can_manage_kitchen: 1, can_manage_debtors: 0, can_manage_creditors: 0
            }
          ];
        }

        for (const r of rolesToSeed) {
          await new Promise((resolve) => {
            db.run(
              `INSERT INTO roles_config (
                role_name, can_see_register, can_see_orders, can_see_pending, can_see_customer, can_see_inventory, can_see_shift, can_see_returns, can_see_settings, can_see_dashboard,
                can_see_invoice, can_see_kitchen, can_see_debtors, can_see_creditors, can_see_transactions, can_see_finance,
                can_sell, can_add_order, can_add_inventory, can_reduce_inventory, can_view_inventory, can_manage_prices, can_give_discount,
                can_void_orders, can_process_returns, can_manage_shifts, can_manage_users, can_edit_settings, can_manage_categories,
                can_manage_invoices, can_manage_kitchen, can_manage_debtors, can_manage_creditors
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(role_name) DO UPDATE SET
                can_see_register=excluded.can_see_register, can_see_orders=excluded.can_see_orders, can_see_pending=excluded.can_see_pending, can_see_customer=excluded.can_see_customer,
                can_see_inventory=excluded.can_see_inventory, can_see_shift=excluded.can_see_shift, can_see_returns=excluded.can_see_returns, can_see_settings=excluded.can_see_settings, can_see_dashboard=excluded.can_see_dashboard,
                can_see_invoice=excluded.can_see_invoice, can_see_kitchen=excluded.can_see_kitchen, can_see_debtors=excluded.can_see_debtors, can_see_creditors=excluded.can_see_creditors,
                can_see_transactions=excluded.can_see_transactions, can_see_finance=excluded.can_see_finance,
                can_sell=excluded.can_sell, can_add_order=excluded.can_add_order, can_add_inventory=excluded.can_add_inventory, can_reduce_inventory=excluded.can_reduce_inventory, can_view_inventory=excluded.can_view_inventory, can_manage_prices=excluded.can_manage_prices, can_give_discount=excluded.can_give_discount,
                can_void_orders=excluded.can_void_orders, can_process_returns=excluded.can_process_returns, can_manage_shifts=excluded.can_manage_shifts, can_manage_users=excluded.can_manage_users, can_edit_settings=excluded.can_edit_settings, can_manage_categories=excluded.can_manage_categories,
                can_manage_invoices=excluded.can_manage_invoices, can_manage_kitchen=excluded.can_manage_kitchen, can_manage_debtors=excluded.can_manage_debtors, can_manage_creditors=excluded.can_manage_creditors`,
              [
                r.role_name,
                r.can_see_register !== undefined ? r.can_see_register : 1,
                r.can_see_orders !== undefined ? r.can_see_orders : 1,
                r.can_see_pending !== undefined ? r.can_see_pending : 0,
                r.can_see_customer !== undefined ? r.can_see_customer : 1,
                r.can_see_inventory !== undefined ? r.can_see_inventory : 0,
                r.can_see_shift !== undefined ? r.can_see_shift : 1,
                r.can_see_returns !== undefined ? r.can_see_returns : 0,
                r.can_see_settings !== undefined ? r.can_see_settings : 0,
                r.can_see_dashboard !== undefined ? r.can_see_dashboard : 0,
                r.can_see_invoice !== undefined ? r.can_see_invoice : 1,
                r.can_see_kitchen !== undefined ? r.can_see_kitchen : 1,
                r.can_see_debtors !== undefined ? r.can_see_debtors : 1,
                r.can_see_creditors !== undefined ? r.can_see_creditors : 1,
                r.can_see_transactions !== undefined ? r.can_see_transactions : 1,
                r.can_see_finance !== undefined ? r.can_see_finance : 1,
                r.can_sell !== undefined ? r.can_sell : 1,
                r.can_add_order !== undefined ? r.can_add_order : 1,
                r.can_add_inventory !== undefined ? r.can_add_inventory : 0,
                r.can_reduce_inventory !== undefined ? r.can_reduce_inventory : 0,
                r.can_view_inventory !== undefined ? r.can_view_inventory : 0,
                r.can_manage_prices !== undefined ? r.can_manage_prices : 0,
                r.can_give_discount !== undefined ? r.can_give_discount : 0,
                r.can_void_orders !== undefined ? r.can_void_orders : 0,
                r.can_process_returns !== undefined ? r.can_process_returns : 0,
                r.can_manage_shifts !== undefined ? r.can_manage_shifts : 0,
                r.can_manage_users !== undefined ? r.can_manage_users : 0,
                r.can_edit_settings !== undefined ? r.can_edit_settings : 0,
                r.can_manage_categories !== undefined ? r.can_manage_categories : 0,
                r.can_manage_invoices !== undefined ? r.can_manage_invoices : 0,
                r.can_manage_kitchen !== undefined ? r.can_manage_kitchen : 1,
                r.can_manage_debtors !== undefined ? r.can_manage_debtors : 0,
                r.can_manage_creditors !== undefined ? r.can_manage_creditors : 0
              ],
              () => resolve()
            );
          });
        }

        // Save business name and prefix to settings
        const settingsToUpsert = [
          ["business_name", company_name],
          ["company_prefix", prefix],
          ["business_type", bizType],
          ["currency", curr],
          ["location", loc],
          ["logo_url", logo],
          ["theme_color", colPrimary],
          ["next_employee_number", "2"],
        ];
        for (const [key, val] of settingsToUpsert) {
          await new Promise((resolve) => {
            db.run(
              `INSERT INTO app_settings (setting_key, setting_value) VALUES (?, ?) ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value`,
              [key, val],
              () => resolve()
            );
          });
        }

        console.log(
          `[INIT] Company "${company_name}" (${bizType}) initialized. First user: ${techUserId}`,
        );
        res.json({
          message: `Company ${company_name} provisioned with isolated database successfully.`,
          company: {
            prefix,
            name: company_name,
            business_type: bizType,
            location: loc,
            currency: curr,
            enabled_tabs: tabs,
            theme_color: colPrimary
          },
          admin: {
            username: techUserId,
            name: adminFullName,
            email: emailToSave,
            password: defaultPassword
          }
        });
      } catch (innerErr) {
        console.error("[INIT SCHEMAS ERROR]", innerErr);
        res.status(500).json({ error: "Initialization failed: " + innerErr.message });
      }
    });
  } catch (e) {
    console.error("[INIT ERROR]", e);
    res.status(500).json({ error: "Initialization failed: " + e.message });
  }
});

// Generate next employee ID using company prefix
app.get("/api/system/next-employee-id", authenticateToken, (req, res) => {
  if (req.user.role !== "HR" && req.user.role !== "CEO")
    return res.status(403).json({ error: "Forbidden" });
  db.get(
    "SELECT setting_value FROM app_settings WHERE setting_key = 'company_prefix'",
    [],
    (prefixErr, prefixRow) => {
      db.all(
        `SELECT employee_code FROM employees WHERE employee_code LIKE ?`,
        [(prefixRow ? prefixRow.setting_value : "EMP") + "%"],
        (err, rows) => {
          let num = 0;
          if (rows && rows.length > 0) {
            const maxNum = rows.reduce((max, row) => {
              if (!row.employee_code) return max;
              const match = row.employee_code.match(/\d+/);
              if (match) {
                const val = parseInt(match[0]);
                return val > max ? val : max;
              }
              return max;
            }, -1);
            if (maxNum >= 0) num = maxNum + 1;
          }
          const prefix = prefixRow ? prefixRow.setting_value : "EMP";
          const nextId = `${prefix}${String(num).padStart(3, "0")}`;
          res.json({ next_id: nextId, prefix, number: num });
        },
      );
    },
  );
});

app.post("/api/employees", authenticateToken, async (req, res) => {
  const _role = (req.user.role || "").toLowerCase();
  if (_role !== "hr" && _role !== "ceo" && _role !== "admin" && _role !== "tech" && _role !== "manager") {
    return res
      .status(403)
      .json({ error: `Forbidden: Only Admin, HR, or CEO can add employees. (Your role is: ${_role})` });
  }
  const {
    first_name,
    last_name,
    email,
    role,
    department,
    salary,
    password,
    photo_base64,
    profile_color,
    layout_type,
  } = req.body;

  // Treat blank/empty email as NULL so the UNIQUE constraint doesn't
  // fire when multiple employees are added without an email address.
  const safeEmail = (email && email.trim()) ? email.trim() : null;

  if (!password)
    return res
      .status(400)
      .json({ error: "Initial login password is required." });

  const salt = await bcrypt.genSalt(10);
  const hashedPassword = await bcrypt.hash(password, salt);

  const nextPayDate = new Date();
  nextPayDate.setDate(nextPayDate.getDate() + 30);
  const nextPayDateStr = nextPayDate.toISOString();

  // Auto-generate employee_code and use it as the login username
  db.get(
    "SELECT setting_value FROM app_settings WHERE setting_key = 'company_prefix'",
    [],
    (prefixErr, prefixRow) => {
      const prefix = prefixRow ? prefixRow.setting_value : "EMP";

      // Wrap generation in a retryable function to handle race conditions gracefully
      function generateAndInsert(retryCount = 0) {
        if (retryCount > 5) {
          return res.status(500).json({ error: "System too busy, could not generate unique ID after multiple attempts. Please try again." });
        }
        
        // Dynamically find the highest existing employee ID to guarantee no duplicates
        db.all(
          `SELECT employee_code FROM employees WHERE employee_code LIKE ?`,
          [prefix + "%"],
          (empErr, rows) => {
            let num = 0; // The very first employee in a company is 000

            if (rows && rows.length > 0) {
              const maxNum = rows.reduce((max, row) => {
                if (!row.employee_code) return max;
                const match = row.employee_code.match(/\d+/);
                if (match) {
                  const val = parseInt(match[0]);
                  return val > max ? val : max;
                }
                return max;
              }, -1);
              if (maxNum >= 0) num = maxNum + 1;
            }

            const auto_employee_code = `${prefix}${String(num).padStart(3, "0")}`;
            // Username IS the employee_code — no manual username needed
            const auto_username = auto_employee_code;

            // Helper: do the actual INSERT and call done(err, ctx)
            function doInsert(emailVal, done) {
              // If safeEmail provided, remove any old inactive/terminated record so it doesn't cause collision or stay terminated
              if (emailVal) {
                db.run("DELETE FROM employees WHERE is_active = 0 AND LOWER(email) = LOWER(?)", [emailVal], () => {
                  db.run(
                    "INSERT INTO employees (first_name, last_name, email, username, role, department, salary, password, employee_code, photo_base64, profile_color, layout_type, next_pay_date, is_active) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)",
                    [first_name, last_name, emailVal, auto_username, role, department, salary, hashedPassword, auto_employee_code, photo_base64, profile_color, layout_type, nextPayDateStr],
                    function(err) { done(err, this); }
                  );
                });
              } else {
                db.run(
                  "INSERT INTO employees (first_name, last_name, email, username, role, department, salary, password, employee_code, photo_base64, profile_color, layout_type, next_pay_date, is_active) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)",
                  [first_name, last_name, null, auto_username, role, department, salary, hashedPassword, auto_employee_code, photo_base64, profile_color, layout_type, nextPayDateStr],
                  function(err) { done(err, this); }
                );
              }
            }

            doInsert(safeEmail, function(err, ctx) {
              // If email caused a unique conflict, silently retry with NULL email
              if (err) {
                const msg = err.message || "";
                const isEmailConflict =
                  (msg.includes("UNIQUE constraint failed") || msg.includes("duplicate key value violates unique constraint")) &&
                  !msg.includes("username") && !msg.includes("employee_code");

                if (isEmailConflict) {
                  console.warn("[ADD EMP] Email conflict on", safeEmail, "— retrying without email.");
                  return doInsert(null, function(err2, ctx2) {
                    if (err2) {
                      const m2 = err2.message || "";
                      if (m2.includes("username") || m2.includes("employee_code")) {
                        console.warn("[ADD EMP] ID Race condition on fallback. Retrying generation...");
                        return generateAndInsert(retryCount + 1);
                      }
                      return res.status(500).json({ error: err2.message });
                    }
                    finishInsert(ctx2);
                  });
                }

                console.error("[ADD EMP ERROR] schema:", getSchema(), "| err:", msg);
                if (msg.includes("username") || msg.includes("employee_code")) {
                  console.warn("[ADD EMP] ID Race condition detected. Retrying generation...");
                  return generateAndInsert(retryCount + 1);
                }
                return res.status(500).json({ error: msg });
              }
              finishInsert(ctx);
            });

            function finishInsert(ctx) {
              if (role) {
                db.run(
                  "INSERT INTO roles_config (role_name) VALUES (?) ON CONFLICT DO NOTHING",
                  [role],
                );
              }
              // Copy default role permissions from roles_config into the new employee's own permission columns
              const newId = ctx.lastID;
              if (role) {
                db.run(
                  `UPDATE employees SET
                            can_see_dashboard    = COALESCE((SELECT can_see_dashboard    FROM roles_config WHERE role_name = ?), 0),
                            can_see_hr           = COALESCE((SELECT can_see_hr           FROM roles_config WHERE role_name = ?), 0),
                            can_see_attendance   = COALESCE((SELECT can_see_attendance   FROM roles_config WHERE role_name = ?), 1),
                            can_see_sme          = COALESCE((SELECT can_see_sme          FROM roles_config WHERE role_name = ?), 0),
                            can_see_pos          = COALESCE((SELECT can_see_pos          FROM roles_config WHERE role_name = ?), 0),
                            can_see_secretary    = COALESCE((SELECT can_see_secretary    FROM roles_config WHERE role_name = ?), 0),
                            can_see_transport    = COALESCE((SELECT can_see_transport    FROM roles_config WHERE role_name = ?), 0),
                            can_see_hardware     = COALESCE((SELECT can_see_hardware     FROM roles_config WHERE role_name = ?), 0),
                            can_see_system_users = COALESCE((SELECT can_see_system_users FROM roles_config WHERE role_name = ?), 0),
                            can_see_schedules    = COALESCE((SELECT can_see_schedules    FROM roles_config WHERE role_name = ?), 0)
                            WHERE id = ?`,
                  [role,role,role,role,role,role,role,role,role,role,newId],
                );
              }
              db.run(
                `INSERT INTO app_settings (setting_key, setting_value) VALUES ('next_employee_number', ?) ON CONFLICT(setting_key) DO UPDATE SET setting_value = EXCLUDED.setting_value`,
                [String(num + 1)],
              );
              emitAndBust("employees", "employees");
              res.json({
                id: newId,
                first_name,
                last_name,
                email,
                username: auto_username,
                employee_code: auto_employee_code,
                message: "Employee added successfully",
                name: `${first_name} ${last_name}`,
                role,
                photo_base64,
                profile_color,
                layout_type,
              });
          } // end finishInsert
        },
      );
    } // end generateAndInsert

    generateAndInsert(0); // Initial call
    },
  );
});


app.patch("/api/employees/:id/permissions", authenticateToken, (req, res) => {
  const _role = (req.user.role || "").toLowerCase();
  if (_role !== "ceo" && _role !== "hr" && _role !== "admin" && _role !== "tech" && _role !== "manager")
    return res.status(403).json({ error: "Forbidden" });
  const { id } = req.params;

  const VALID_PERM_COLS = [
    "can_see_dashboard",
    "can_see_hr",
    "can_see_attendance",
    "can_see_sme",
    "can_see_pos",
    "can_see_secretary",
    "can_see_transport",
    "can_see_hardware",
    "can_see_system_users",
    "can_see_schedules",
  ];

  // Build a targeted SET clause only for the keys actually sent in the request body
  const setClauses = [];
  const values = [];
  for (const col of VALID_PERM_COLS) {
    if (col in req.body) {
      setClauses.push(`${col} = ?`);
      values.push(req.body[col] ? 1 : 0);
    }
  }

  if (setClauses.length === 0) {
    return res
      .status(400)
      .json({ error: "No valid permission fields provided." });
  }

  values.push(id); // for WHERE id = ?
  db.run(
    `UPDATE employees SET ${setClauses.join(", ")} WHERE id = ?`,
    values,
    function (err) {
      if (err) {
        console.error("[PATCH permissions] DB error:", err.message);
        return res.status(500).json({ error: err.message });
      }
      bustCache(getSchema(), "employees");
      res.json({ message: "Permission updated successfully." });
    },
  );
});

app.delete("/api/employees/:id", authenticateToken, (req, res) => {
  const _role = (req.user.role || "").toLowerCase();
  if (_role !== "ceo" && _role !== "hr" && _role !== "admin" && _role !== "tech" && _role !== "manager")
    return res.status(403).json({ error: "Forbidden" });
  const { id } = req.params;

  // Fully delete the employee from the database so they are completely removed and do not stay terminated
  db.run("DELETE FROM employees WHERE id = ?", [id], function (err) {
    if (err) {
      console.error("[TERMINATION DELETE ERROR]", err);
      return res.status(500).json({ error: err.message });
    }
    // Clean up dependent notes or open shifts
    db.run("DELETE FROM employee_notes WHERE employee_id = ?", [id], () => {});
    db.run("UPDATE shifts SET status = 'CLOSED', close_time = CURRENT_TIMESTAMP WHERE opened_by = ? AND status = 'OPEN'", [id], () => {});

    emitAndBust("employees", "employees");
    res.json({
      message: "Employee terminated and deleted successfully.",
    });
  });
});

// Admin change any employee's PIN directly
app.patch("/api/employees/:id/pin", authenticateToken, async (req, res) => {
  const _role = (req.user.role || "").toLowerCase();
  if (_role !== "ceo" && _role !== "hr" && _role !== "admin" && _role !== "tech" && _role !== "manager") {
    return res.status(403).json({ error: "Forbidden: Only Admin, HR, Manager or CEO can change staff PINs." });
  }
  const { id } = req.params;
  const { pin, password } = req.body;
  const newPin = (pin || password || "").toString().trim();

  if (!newPin || newPin.length < 4) {
    return res.status(400).json({ error: "PIN must be at least 4 digits" });
  }

  try {
    const hashed = await bcrypt.hash(newPin, 10);
    db.run("UPDATE employees SET password = ? WHERE id = ?", [hashed, id], function (err) {
      if (err) {
        console.error("[UPDATE PIN ERROR]", err);
        return res.status(500).json({ error: err.message });
      }
      if (this.changes === 0) {
        return res.status(404).json({ error: "Employee not found." });
      }
      emitAndBust("employees", "employees");
      res.json({ message: "Staff PIN changed successfully." });
    });
  } catch (e) {
    console.error("[HASH PIN ERROR]", e);
    res.status(500).json({ error: "Failed to process PIN" });
  }
});

// Suspend an employee account (reversible — preserves credentials)
app.patch("/api/employees/:id/suspend", authenticateToken, (req, res) => {
  const _role = (req.user.role || "").toLowerCase();
  if (_role !== "ceo" && _role !== "hr" && _role !== "admin" && _role !== "tech" && _role !== "manager")
    return res.status(403).json({ error: "Forbidden" });
  db.run(
    "UPDATE employees SET is_suspended = 1 WHERE id = ? AND is_active = 1",
    [req.params.id],
    function (err) {
      if (err) return res.status(500).json({ error: err.message });
      emitAndBust("employees", "employees");
      res.json({
        message: "Account suspended. Employee cannot log in until restored.",
      });
    },
  );
});

// Unsuspend (restore) an employee account
app.patch("/api/employees/:id/unsuspend", authenticateToken, (req, res) => {
  const _role = (req.user.role || "").toLowerCase();
  if (_role !== "ceo" && _role !== "hr" && _role !== "admin" && _role !== "tech" && _role !== "manager")
    return res.status(403).json({ error: "Forbidden" });
  db.run(
    "UPDATE employees SET is_suspended = 0 WHERE id = ? AND is_active = 1",
    [req.params.id],
    function (err) {
      if (err) return res.status(500).json({ error: err.message });
      emitAndBust("employees", "employees");
      res.json({ message: "Account restored. Employee can now log in." });
    },
  );
});

app.post("/api/employees/me/pin", authenticateToken, (req, res) => {
  const { currentPin, newPin } = req.body;
  const userId = req.user.id; // From JWT
  if (!currentPin || !newPin) return res.status(400).json({ error: "Missing pins" });

  db.get("SELECT password FROM employees WHERE id = ?", [userId], (err, row) => {
    if (err) return res.status(500).json({ error: "Database error" });
    if (!row) return res.status(404).json({ error: "User not found" });

    bcrypt.compare(currentPin, row.password, (err, isMatch) => {
      if (err) return res.status(500).json({ error: "Comparison error" });
      if (!isMatch) return res.status(400).json({ error: "Incorrect current PIN" });

      bcrypt.hash(newPin, 10, (err, hash) => {
        if (err) return res.status(500).json({ error: "Hashing error" });
        db.run("UPDATE employees SET password = ? WHERE id = ?", [hash, userId], (err) => {
          if (err) return res.status(500).json({ error: "Failed to update PIN" });
          res.json({ message: "PIN changed successfully" });
        });
      });
    });
  });
});

app.put("/api/employees/:id/role", authenticateToken, (req, res) => {
  const _role = (req.user.role || "").toLowerCase();
  if (_role !== "ceo" && _role !== "hr" && _role !== "admin" && _role !== "tech" && _role !== "manager")
    return res.status(403).json({ error: "Forbidden" });
  const { id } = req.params;
  const { role } = req.body;
  db.run(
    "UPDATE employees SET role = ? WHERE id = ?",
    [role, id],
    function (err) {
      if (err) return res.status(500).json({ error: err.message });
      emitAndBust("employees", "employees");
      res.json({ message: "Employee role updated successfully" });
    },
  );
});

// 2. Role Configuration (Dynamic Engine - Custom Typed Roles)
app.get("/api/roles", authenticateToken, (req, res) => {
  const schema = getSchema();
  db.all("SELECT * FROM roles_config ORDER BY role_name ASC", [], (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    res.json({ roles: rows || [] });
  });
});

app.post("/api/roles", authenticateToken, (req, res) => {
  const isAllowed = (req.user && (
    req.user.role === "TECH" || req.user.role === "Tech" || req.user.name === "System Technician" ||
    (req.user.permissions && req.user.permissions.can_manage_users) ||
    ["admin", "manager", "ceo", "hr"].includes((req.user.role || "").toLowerCase())
  ));
  if (!isAllowed) return res.status(403).json({ error: "Forbidden: insufficient permissions to create roles." });

  const {
    name,
    role_name,
    can_see_register,
    can_see_orders,
    can_see_pending,
    can_see_customer,
    can_see_inventory,
    can_see_shift,
    can_see_returns,
    can_see_settings,
    can_see_dashboard,
    can_see_invoice,
    can_see_kitchen,
    can_see_debtors,
    can_see_creditors,
    can_sell,
    can_add_order,
    can_add_inventory,
    can_reduce_inventory,
    can_view_inventory,
    can_manage_prices,
    can_give_discount,
    can_void_orders,
    can_process_returns,
    can_manage_shifts,
    can_manage_users,
    can_edit_settings,
    can_manage_categories,
    can_manage_invoices,
    can_manage_kitchen,
    can_manage_debtors,
    can_manage_creditors,
    can_see_transactions,
    can_see_finance
  } = req.body;

  const targetName = (role_name || name || "").trim();
  if (!targetName) return res.status(400).json({ error: "Role name is required" });

  db.run(
    `INSERT INTO roles_config (
      role_name, can_see_register, can_see_orders, can_see_pending, can_see_customer,
      can_see_inventory, can_see_shift, can_see_returns, can_see_settings, can_see_dashboard,
      can_see_invoice, can_see_kitchen, can_see_debtors, can_see_creditors, can_see_transactions, can_see_finance,
      can_sell, can_add_order, can_add_inventory, can_reduce_inventory, can_view_inventory, can_manage_prices, can_give_discount,
      can_void_orders, can_process_returns, can_manage_shifts, can_manage_users, can_edit_settings, can_manage_categories,
      can_manage_invoices, can_manage_kitchen, can_manage_debtors, can_manage_creditors
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(role_name) DO UPDATE SET
      can_see_register=excluded.can_see_register,
      can_see_orders=excluded.can_see_orders,
      can_see_pending=excluded.can_see_pending,
      can_see_customer=excluded.can_see_customer,
      can_see_inventory=excluded.can_see_inventory,
      can_see_shift=excluded.can_see_shift,
      can_see_returns=excluded.can_see_returns,
      can_see_settings=excluded.can_see_settings,
      can_see_dashboard=excluded.can_see_dashboard,
      can_see_invoice=excluded.can_see_invoice,
      can_see_kitchen=excluded.can_see_kitchen,
      can_see_debtors=excluded.can_see_debtors,
      can_see_creditors=excluded.can_see_creditors,
      can_see_transactions=excluded.can_see_transactions,
      can_see_finance=excluded.can_see_finance,
      can_sell=excluded.can_sell,
      can_add_order=excluded.can_add_order,
      can_add_inventory=excluded.can_add_inventory,
      can_reduce_inventory=excluded.can_reduce_inventory,
      can_view_inventory=excluded.can_view_inventory,
      can_manage_prices=excluded.can_manage_prices,
      can_give_discount=excluded.can_give_discount,
      can_void_orders=excluded.can_void_orders,
      can_process_returns=excluded.can_process_returns,
      can_manage_shifts=excluded.can_manage_shifts,
      can_manage_users=excluded.can_manage_users,
      can_edit_settings=excluded.can_edit_settings,
      can_manage_categories=excluded.can_manage_categories,
      can_manage_invoices=excluded.can_manage_invoices,
      can_manage_kitchen=excluded.can_manage_kitchen,
      can_manage_debtors=excluded.can_manage_debtors,
      can_manage_creditors=excluded.can_manage_creditors`,
    [
      targetName,
      can_see_register !== undefined ? (can_see_register ? 1 : 0) : 1,
      can_see_orders !== undefined ? (can_see_orders ? 1 : 0) : 1,
      can_see_pending !== undefined ? (can_see_pending ? 1 : 0) : 0,
      can_see_customer !== undefined ? (can_see_customer ? 1 : 0) : 1,
      can_see_inventory !== undefined ? (can_see_inventory ? 1 : 0) : 0,
      can_see_shift !== undefined ? (can_see_shift ? 1 : 0) : 1,
      can_see_returns !== undefined ? (can_see_returns ? 1 : 0) : 0,
      can_see_settings !== undefined ? (can_see_settings ? 1 : 0) : 0,
      can_see_dashboard !== undefined ? (can_see_dashboard ? 1 : 0) : 0,
      can_see_invoice !== undefined ? (can_see_invoice ? 1 : 0) : 1,
      can_see_kitchen !== undefined ? (can_see_kitchen ? 1 : 0) : 1,
      can_see_debtors !== undefined ? (can_see_debtors ? 1 : 0) : 1,
      can_see_creditors !== undefined ? (can_see_creditors ? 1 : 0) : 1,
      can_see_transactions !== undefined ? (can_see_transactions ? 1 : 0) : 1,
      can_see_finance !== undefined ? (can_see_finance ? 1 : 0) : 1,
      can_sell !== undefined ? (can_sell ? 1 : 0) : 1,
      can_add_order !== undefined ? (can_add_order ? 1 : 0) : 1,
      can_add_inventory !== undefined ? (can_add_inventory ? 1 : 0) : 0,
      can_reduce_inventory !== undefined ? (can_reduce_inventory ? 1 : 0) : 0,
      can_view_inventory !== undefined ? (can_view_inventory ? 1 : 0) : 0,
      can_manage_prices !== undefined ? (can_manage_prices ? 1 : 0) : 0,
      can_give_discount !== undefined ? (can_give_discount ? 1 : 0) : 0,
      can_void_orders !== undefined ? (can_void_orders ? 1 : 0) : 0,
      can_process_returns !== undefined ? (can_process_returns ? 1 : 0) : 0,
      can_manage_shifts !== undefined ? (can_manage_shifts ? 1 : 0) : 0,
      can_manage_users !== undefined ? (can_manage_users ? 1 : 0) : 0,
      can_edit_settings !== undefined ? (can_edit_settings ? 1 : 0) : 0,
      can_manage_categories !== undefined ? (can_manage_categories ? 1 : 0) : 0,
      can_manage_invoices !== undefined ? (can_manage_invoices ? 1 : 0) : 0,
      can_manage_kitchen !== undefined ? (can_manage_kitchen ? 1 : 0) : 1,
      can_manage_debtors !== undefined ? (can_manage_debtors ? 1 : 0) : 0,
      can_manage_creditors !== undefined ? (can_manage_creditors ? 1 : 0) : 0
    ],
    function (err) {
      if (err) return res.status(500).json({ error: err.message });
      emitAndBust("roles", "roles");
      res.json({ id: this.lastID, message: `Role '${targetName}' saved successfully.` });
    },
  );
});

app.put("/api/roles/:name", authenticateToken, (req, res) => {
  const isAllowed = (req.user && (
    req.user.role === "TECH" || req.user.role === "Tech" || req.user.name === "System Technician" ||
    (req.user.permissions && req.user.permissions.can_manage_users) ||
    ["admin", "manager", "ceo", "hr"].includes((req.user.role || "").toLowerCase())
  ));
  if (!isAllowed) return res.status(403).json({ error: "Forbidden: insufficient permissions." });
  const { name } = req.params;
  const {
    can_see_register,
    can_see_orders,
    can_see_pending,
    can_see_customer,
    can_see_inventory,
    can_see_shift,
    can_see_returns,
    can_see_settings,
    can_see_dashboard,
    can_see_invoice,
    can_see_kitchen,
    can_see_debtors,
    can_see_creditors,
    can_sell,
    can_add_order,
    can_add_inventory,
    can_reduce_inventory,
    can_view_inventory,
    can_manage_prices,
    can_give_discount,
    can_void_orders,
    can_process_returns,
    can_manage_shifts,
    can_manage_users,
    can_edit_settings,
    can_manage_categories,
    can_manage_invoices,
    can_manage_kitchen,
    can_manage_debtors,
    can_manage_creditors
  } = req.body;

  db.run(
    `
      INSERT INTO roles_config (
        role_name, can_see_register, can_see_orders, can_see_pending, can_see_customer,
        can_see_inventory, can_see_shift, can_see_returns, can_see_settings, can_see_dashboard,
        can_see_invoice, can_see_kitchen, can_see_debtors, can_see_creditors, can_see_transactions, can_see_finance,
        can_sell, can_add_order, can_add_inventory, can_reduce_inventory, can_view_inventory, can_manage_prices, can_give_discount,
        can_void_orders, can_process_returns, can_manage_shifts, can_manage_users, can_edit_settings, can_manage_categories,
        can_manage_invoices, can_manage_kitchen, can_manage_debtors, can_manage_creditors
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(role_name) DO UPDATE SET
        can_see_register=excluded.can_see_register,
        can_see_orders=excluded.can_see_orders,
        can_see_pending=excluded.can_see_pending,
        can_see_customer=excluded.can_see_customer,
        can_see_inventory=excluded.can_see_inventory,
        can_see_shift=excluded.can_see_shift,
        can_see_returns=excluded.can_see_returns,
        can_see_settings=excluded.can_see_settings,
        can_see_dashboard=excluded.can_see_dashboard,
        can_see_invoice=excluded.can_see_invoice,
        can_see_kitchen=excluded.can_see_kitchen,
        can_see_debtors=excluded.can_see_debtors,
        can_see_creditors=excluded.can_see_creditors,
        can_see_transactions=excluded.can_see_transactions,
        can_see_finance=excluded.can_see_finance,
        can_sell=excluded.can_sell,
        can_add_order=excluded.can_add_order,
        can_add_inventory=excluded.can_add_inventory,
        can_reduce_inventory=excluded.can_reduce_inventory,
        can_view_inventory=excluded.can_view_inventory,
        can_manage_prices=excluded.can_manage_prices,
        can_give_discount=excluded.can_give_discount,
        can_void_orders=excluded.can_void_orders,
        can_process_returns=excluded.can_process_returns,
        can_manage_shifts=excluded.can_manage_shifts,
        can_manage_users=excluded.can_manage_users,
        can_edit_settings=excluded.can_edit_settings,
        can_manage_categories=excluded.can_manage_categories,
        can_manage_invoices=excluded.can_manage_invoices,
        can_manage_kitchen=excluded.can_manage_kitchen,
        can_manage_debtors=excluded.can_manage_debtors,
        can_manage_creditors=excluded.can_manage_creditors
    `,
    [
      name,
      can_see_register !== undefined ? (can_see_register ? 1 : 0) : 1,
      can_see_orders !== undefined ? (can_see_orders ? 1 : 0) : 1,
      can_see_pending !== undefined ? (can_see_pending ? 1 : 0) : 0,
      can_see_customer !== undefined ? (can_see_customer ? 1 : 0) : 1,
      can_see_inventory !== undefined ? (can_see_inventory ? 1 : 0) : 0,
      can_see_shift !== undefined ? (can_see_shift ? 1 : 0) : 1,
      can_see_returns !== undefined ? (can_see_returns ? 1 : 0) : 0,
      can_see_settings !== undefined ? (can_see_settings ? 1 : 0) : 0,
      can_see_dashboard !== undefined ? (can_see_dashboard ? 1 : 0) : 0,
      can_see_invoice !== undefined ? (can_see_invoice ? 1 : 0) : 1,
      can_see_kitchen !== undefined ? (can_see_kitchen ? 1 : 0) : 1,
      can_see_debtors !== undefined ? (can_see_debtors ? 1 : 0) : 1,
      can_see_creditors !== undefined ? (can_see_creditors ? 1 : 0) : 1,
      can_see_transactions !== undefined ? (can_see_transactions ? 1 : 0) : 1,
      can_see_finance !== undefined ? (can_see_finance ? 1 : 0) : 1,
      can_sell !== undefined ? (can_sell ? 1 : 0) : 1,
      can_add_order !== undefined ? (can_add_order ? 1 : 0) : 1,
      can_add_inventory !== undefined ? (can_add_inventory ? 1 : 0) : 0,
      can_reduce_inventory !== undefined ? (can_reduce_inventory ? 1 : 0) : 0,
      can_view_inventory !== undefined ? (can_view_inventory ? 1 : 0) : 0,
      can_manage_prices !== undefined ? (can_manage_prices ? 1 : 0) : 0,
      can_give_discount !== undefined ? (can_give_discount ? 1 : 0) : 0,
      can_void_orders !== undefined ? (can_void_orders ? 1 : 0) : 0,
      can_process_returns !== undefined ? (can_process_returns ? 1 : 0) : 0,
      can_manage_shifts !== undefined ? (can_manage_shifts ? 1 : 0) : 0,
      can_manage_users !== undefined ? (can_manage_users ? 1 : 0) : 0,
      can_edit_settings !== undefined ? (can_edit_settings ? 1 : 0) : 0,
      can_manage_categories !== undefined ? (can_manage_categories ? 1 : 0) : 0,
      can_manage_invoices !== undefined ? (can_manage_invoices ? 1 : 0) : 0,
      can_manage_kitchen !== undefined ? (can_manage_kitchen ? 1 : 0) : 1,
      can_manage_debtors !== undefined ? (can_manage_debtors ? 1 : 0) : 0,
      can_manage_creditors !== undefined ? (can_manage_creditors ? 1 : 0) : 0
    ],
    function (err) {
      if (err) return res.status(500).json({ error: err.message });

      // Propagate to employees with this role
      db.run(
        `UPDATE employees SET 
          can_see_register=?, can_see_orders=?, can_see_pending=?, can_see_customer=?, can_see_inventory=?, can_see_shift=?, can_see_returns=?, can_see_settings=?, can_see_dashboard=?,
          can_see_invoice=?, can_see_kitchen=?, can_see_debtors=?, can_see_creditors=?,
          can_sell=?, can_add_order=?, can_add_inventory=?, can_reduce_inventory=?, can_view_inventory=?, can_manage_prices=?, can_give_discount=?, can_void_orders=?, can_process_returns=?, can_manage_shifts=?, can_manage_users=?, can_edit_settings=?, can_manage_categories=?,
          can_manage_invoices=?, can_manage_kitchen=?, can_manage_debtors=?, can_manage_creditors=?
         WHERE role = ?`,
        [
          can_see_register ? 1 : 0, can_see_orders ? 1 : 0, can_see_pending ? 1 : 0, can_see_customer ? 1 : 0, can_see_inventory ? 1 : 0, can_see_shift ? 1 : 0, can_see_returns ? 1 : 0, can_see_settings ? 1 : 0, can_see_dashboard ? 1 : 0,
          can_see_invoice ? 1 : 0, can_see_kitchen ? 1 : 0, can_see_debtors ? 1 : 0, can_see_creditors ? 1 : 0,
          can_sell ? 1 : 0, can_add_order ? 1 : 0, can_add_inventory ? 1 : 0, can_reduce_inventory ? 1 : 0, can_view_inventory ? 1 : 0, can_manage_prices ? 1 : 0, can_give_discount ? 1 : 0, can_void_orders ? 1 : 0, can_process_returns ? 1 : 0, can_manage_shifts ? 1 : 0, can_manage_users ? 1 : 0, can_edit_settings ? 1 : 0, can_manage_categories ? 1 : 0,
          can_manage_invoices ? 1 : 0, can_manage_kitchen ? 1 : 0, can_manage_debtors ? 1 : 0, can_manage_creditors ? 1 : 0,
          name,
        ],
        function () {
          emitAndBust("roles", "roles");
          bustCache(getSchema(), "employees");
          res.json({
            message: `Role '${name}' limits updated and applied to existing staff.`,
          });
        },
      );
    },
  );
});

// Set portal password for all employees with a given role
app.patch("/api/roles/:name/password", authenticateToken, async (req, res) => {
  const _role = (req.user.role || "").toLowerCase();
  if (_role !== "ceo" && _role !== "hr" && _role !== "admin" && _role !== "tech" && _role !== "manager")
    return res.status(403).json({ error: "Forbidden" });
  const { name } = req.params;
  const { password } = req.body;
  if (!password || password.trim().length < 1)
    return res.status(400).json({ error: "Password required" });
  try {
    const hashed = await bcrypt.hash(password, 10);
    db.run(
      "UPDATE employees SET password = ? WHERE role = ?",
      [hashed, name],
      function (err) {
        if (err) return res.status(500).json({ error: err.message });
        emitAndBust("employees", "employees");
        res.json({
          message: `Password set for ${this.changes} user(s) with role '${name}'`,
          updated: this.changes,
        });
      },
    );
  } catch (e) {
    res.status(500).json({ error: "Encryption failed" });
  }
});

app.delete("/api/roles/:roleName", authenticateToken, (req, res) => {
  const _role = (req.user.role || "").toLowerCase();
  if (_role !== "ceo" && _role !== "hr" && _role !== "admin" && _role !== "tech" && _role !== "manager")
    return res.status(403).json({ error: "Forbidden" });
  const { roleName } = req.params;
  db.run(
    "DELETE FROM roles_config WHERE role_name = ?",
    [roleName],
    function (err) {
      if (err) return res.status(500).json({ error: err.message });
      emitAndBust("roles", "roles");
      res.json({ message: "Role deleted" });
    },
  );
});

// ==== COMPANY INFO & ACTIVE BRANDING ====
app.get("/api/company/info", authenticateToken, (req, res) => {
  const prefix = (req.user.prefix || "public").toUpperCase();
  asyncLocalStorage.run("public", () => {
    db.get("SELECT * FROM companies WHERE UPPER(prefix) = ?", [prefix], (err, row) => {
      if (err || !row) {
        return res.json({
          name: "Jomish POS Store",
          prefix: prefix,
          business_type: "supermarket",
          location: "Kampala, Uganda",
          logo_url: "favicon.png",
          currency: "Sh",
          theme_color: "#0284c7",
          theme_accent: "#f59e0b",
          theme_sidebar: "#0f172a",
          enabled_tabs: ["register", "orders", "pending", "customer", "inventory", "shift", "returns", "invoice", "debtors", "creditors", "transactions", "finance", "settings"]
        });
      }
      let parsedTabs = ["register", "orders", "customer", "inventory", "shift", "returns", "invoice", "debtors", "creditors", "transactions", "finance", "settings"];
      try {
        if (typeof row.enabled_tabs === "string") {
          parsedTabs = JSON.parse(row.enabled_tabs);
        } else if (Array.isArray(row.enabled_tabs)) {
          parsedTabs = row.enabled_tabs;
        }
      } catch (_) {}

      // Ensure newly added core tabs (finance, transactions, debtors, creditors, invoice) are included unless explicitly removed
      const coreTabs = ["invoice", "debtors", "creditors", "transactions", "finance"];
      coreTabs.forEach(t => {
        if (!parsedTabs.includes(t)) parsedTabs.push(t);
      });

      res.json({
        ...row,
        enabled_tabs: parsedTabs
      });
    });
  });
});

app.put("/api/company/info", authenticateToken, (req, res) => {
  const isAllowed = req.user.role === "TECH" || req.user.role === "Tech" || req.user.name === "System Technician" ||
    (req.user.permissions && req.user.permissions.can_edit_settings) ||
    ["admin", "manager", "ceo"].includes((req.user.role || "").toLowerCase());
  if (!isAllowed) return res.status(403).json({ error: "Forbidden" });

  const prefix = (req.user.prefix || "public").toUpperCase();
  const { name, location, logo_url, currency, theme_color, theme_accent, theme_sidebar } = req.body;

  asyncLocalStorage.run("public", () => {
    db.run(
      `UPDATE companies SET 
        name = COALESCE(?, name),
        location = COALESCE(?, location),
        logo_url = COALESCE(?, logo_url),
        currency = COALESCE(?, currency),
        theme_color = COALESCE(?, theme_color),
        theme_accent = COALESCE(?, theme_accent),
        theme_sidebar = COALESCE(?, theme_sidebar)
       WHERE UPPER(prefix) = ?`,
      [name, location, logo_url, currency, theme_color, theme_accent, theme_sidebar, prefix],
      function (err) {
        if (err) return res.status(500).json({ error: err.message });
        res.json({ message: "Store settings and branding updated successfully." });
      }
    );
  });
});

// ==== PRODUCT CATEGORIES CRUD ====
app.get("/api/categories", authenticateToken, (req, res) => {
  db.all("SELECT * FROM product_categories ORDER BY display_order ASC, name ASC", [], (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    res.json({ categories: rows || [] });
  });
});

app.post("/api/categories", authenticateToken, (req, res) => {
  const isAllowed = req.user.role === "TECH" || req.user.role === "Tech" ||
    (req.user.permissions && (req.user.permissions.can_add_inventory || req.user.permissions.can_manage_categories)) ||
    ["admin", "manager", "ceo"].includes((req.user.role || "").toLowerCase());
  if (!isAllowed) return res.status(403).json({ error: "Forbidden: cannot create categories" });

  const { name, icon, color, display_order } = req.body;
  if (!name || !name.trim()) return res.status(400).json({ error: "Category name required" });

  db.run(
    "INSERT INTO product_categories (name, icon, color, display_order) VALUES (?, ?, ?, ?)",
    [name.trim(), icon || "fa-solid fa-tag", color || "#3b82f6", display_order || 0],
    function (err) {
      if (err) return res.status(500).json({ error: err.message });
      emitAndBust("categories", "categories");
      res.json({ id: this.lastID, name: name.trim(), message: "Category created" });
    }
  );
});

app.put("/api/categories/:id", authenticateToken, (req, res) => {
  const isAllowed = req.user.role === "TECH" || req.user.role === "Tech" ||
    (req.user.permissions && (req.user.permissions.can_add_inventory || req.user.permissions.can_manage_categories)) ||
    ["admin", "manager", "ceo"].includes((req.user.role || "").toLowerCase());
  if (!isAllowed) return res.status(403).json({ error: "Forbidden" });

  const { name, icon, color, display_order } = req.body;
  db.run(
    `UPDATE product_categories SET 
      name = COALESCE(?, name),
      icon = COALESCE(?, icon),
      color = COALESCE(?, color),
      display_order = COALESCE(?, display_order)
     WHERE id = ?`,
    [name, icon, color, display_order, req.params.id],
    function (err) {
      if (err) return res.status(500).json({ error: err.message });
      emitAndBust("categories", "categories");
      res.json({ message: "Category updated" });
    }
  );
});

app.delete("/api/categories/:id", authenticateToken, (req, res) => {
  const isAllowed = req.user.role === "TECH" || req.user.role === "Tech" ||
    (req.user.permissions && (req.user.permissions.can_add_inventory || req.user.permissions.can_manage_categories)) ||
    ["admin", "manager", "ceo"].includes((req.user.role || "").toLowerCase());
  if (!isAllowed) return res.status(403).json({ error: "Forbidden" });

  db.run("DELETE FROM product_categories WHERE id = ?", [req.params.id], function (err) {
    if (err) return res.status(500).json({ error: err.message });
    emitAndBust("categories", "categories");
    res.json({ message: "Category deleted" });
  });
});

// ==== SALES RETURNS & REFUNDS ====
app.get("/api/returns", authenticateToken, (req, res) => {
  db.all("SELECT * FROM order_returns ORDER BY return_date DESC LIMIT 150", [], (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    res.json({ returns: rows || [] });
  });
});

app.post("/api/returns", authenticateToken, (req, res) => {
  const isAllowed = req.user.role === "TECH" || req.user.role === "Tech" ||
    (req.user.permissions && req.user.permissions.can_process_returns) ||
    ["admin", "manager", "supervisor", "ceo"].includes((req.user.role || "").toLowerCase());
  if (!isAllowed) return res.status(403).json({ error: "Forbidden: permission to process returns is required." });

  const { receipt_no, pos_order_id, product_id, product_name, qty, refund_amount, refund_method, reason } = req.body;
  const processedBy = req.user ? (req.user.name || req.user.username || "Staff") : "Staff";
  const numQty = parseInt(qty) || 1;
  const refundAmt = parseFloat(refund_amount) || 0;

  db.run(
    `INSERT INTO order_returns (receipt_no, pos_order_id, product_id, product_name, qty, refund_amount, refund_method, reason, processed_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [receipt_no || null, pos_order_id || null, product_id || null, product_name || "Returned Item", numQty, refundAmt, refund_method || "CASH", reason || "", processedBy],
    function (err) {
      if (err) return res.status(500).json({ error: err.message });

      // Restore product inventory
      if (product_id) {
        db.run("UPDATE products SET stock = stock + ? WHERE id = ?", [numQty, product_id], () => {});
        db.run(
          "INSERT INTO stock_movements (product_id, product_name, movement_type, qty, note, performed_by) VALUES (?, ?, 'RETURN', ?, ?, ?)",
          [product_id, product_name, numQty, `Return against receipt #${receipt_no || ''}: ${reason || ''}`, processedBy],
          () => {}
        );
      }

      // Record transaction
      db.run(
        "INSERT INTO transactions (amount, type, description, recorded_by) VALUES (?, 'EXPENSE', ?, ?)",
        [refundAmt, `Return Refund: ${product_name} (x${numQty}) - Receipt #${receipt_no || 'N/A'}`, req.user ? req.user.id : null],
        () => {}
      );

      emitAndBust("products", "products");
      emitAndBust("transactions", "transactions");
      res.json({ id: this.lastID, message: "Return processed and stock restored." });
    }
  );
});

// ==== ORDERS LIST WITH WORKER & SEARCH FILTERS ====
app.get("/api/orders/list", authenticateToken, (req, res) => {
  const { search, cashier_id, date, status } = req.query;
  let sql = `
    SELECT o.*, e.username as cashier_username, e.first_name as cashier_first_name, e.last_name as cashier_last_name
    FROM pos_orders o
    LEFT JOIN employees e ON o.cashier_id = e.id
    WHERE 1=1
  `;
  const params = [];
  if (search && search.trim()) {
    const s = `%${search.trim()}%`;
    sql += ` AND (o.id LIKE ? OR CAST(o.invoice_number AS TEXT) LIKE ? OR o.buyer_name LIKE ? OR o.buyer_phone LIKE ? OR o.served_by LIKE ? OR o.payment_method LIKE ?)`;
    params.push(s, s, s, s, s, s);
  }
  if (cashier_id) {
    sql += ` AND o.cashier_id = ?`;
    params.push(cashier_id);
  }
  if (date) {
    sql += ` AND DATE(o.order_date) = DATE(?)`;
    params.push(date);
  }
  sql += ` ORDER BY o.order_date DESC LIMIT 150`;

  db.all(sql, params, (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    res.json({ orders: rows || [] });
  });
});

// ==== INVOICES API ====
app.get("/api/invoices", authenticateToken, (req, res) => {
  const { search, status } = req.query;
  let sql = `
    SELECT o.id, o.invoice_number, o.order_date, o.total_amount, o.amount_paid, o.payment_method,
           o.buyer_name, o.buyer_phone, o.served_by,
           (o.total_amount - o.amount_paid) as balance_due
    FROM pos_orders o
    WHERE (o.invoice_number IS NOT NULL OR o.payment_method IN ('INVOICE', 'COD', 'CREDIT'))
  `;
  const params = [];
  if (search && search.trim()) {
    const s = `%${search.trim()}%`;
    sql += ` AND (CAST(o.invoice_number AS TEXT) LIKE ? OR o.buyer_name LIKE ? OR o.buyer_phone LIKE ? OR CAST(o.id AS TEXT) LIKE ?)`;
    params.push(s, s, s, s);
  }
  sql += ` ORDER BY o.order_date DESC LIMIT 150`;

  db.all(sql, params, (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    res.json({ invoices: rows || [] });
  });
});

// ==== KITCHEN TOKENS API ====
app.get("/api/kitchen/tokens", authenticateToken, (req, res) => {
  const { status, search } = req.query;
  let sql = `SELECT * FROM kitchen_tokens WHERE 1=1`;
  const params = [];
  if (status && status !== "ALL") {
    sql += ` AND status = ?`;
    params.push(status);
  }
  if (search && search.trim()) {
    const s = `%${search.trim()}%`;
    sql += ` AND (token_code LIKE ? OR CAST(token_number AS TEXT) LIKE ? OR table_label LIKE ? OR server_name LIKE ? OR items_summary LIKE ?)`;
    params.push(s, s, s, s, s);
  }
  sql += ` ORDER BY id DESC LIMIT 100`;

  db.all(sql, params, (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    res.json({ tokens: rows || [] });
  });
});

app.post("/api/kitchen/tokens", authenticateToken, (req, res) => {
  const { pos_order_id, table_label, server_name, items_summary, items_json, notes } = req.body;
  const staff = server_name || (req.user ? (req.user.name || req.user.username) : "Staff");

  db.get("SELECT COALESCE(MAX(token_number), 0) + 1 as next_token FROM kitchen_tokens WHERE DATE(created_at) = CURRENT_DATE", [], (err, row) => {
    const tokenNum = (row && row.next_token) ? parseInt(row.next_token) : 1;
    const tokenCode = `KT-${String(tokenNum).padStart(3, "0")}`;

    db.run(
      `INSERT INTO kitchen_tokens (token_number, token_code, pos_order_id, table_label, server_name, items_summary, items_json, notes, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'PENDING')`,
      [tokenNum, tokenCode, pos_order_id || null, table_label || "Takeaway", staff, items_summary || "", items_json || "[]", notes || ""],
      function (insErr) {
        if (insErr) return res.status(500).json({ error: insErr.message });
        res.json({
          id: this.lastID,
          token_number: tokenNum,
          token_code: tokenCode,
          message: `Kitchen Token #${tokenCode} generated successfully!`
        });
      }
    );
  });
});

app.patch("/api/kitchen/tokens/:id/status", authenticateToken, (req, res) => {
  const { status } = req.body; // 'PENDING', 'PREPARING', 'READY', 'SERVED', 'CANCELLED'
  const id = req.params.id;
  db.run("UPDATE kitchen_tokens SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?", [status, id], function (err) {
    if (err) return res.status(500).json({ error: err.message });
    res.json({ message: `Token status updated to ${status}` });
  });
});

// ==== DEBTORS API (Accounts Receivable) ====
app.get("/api/debtors", authenticateToken, (req, res) => {
  const { search } = req.query;
  let sql = `
    SELECT 
      c.id, c.buyer_name, c.buyer_phone, c.pos_order_id, c.total_amount, c.amount_paid, c.balance,
      c.promised_date, c.created_at, p.invoice_number, p.order_date
    FROM credit_records c
    LEFT JOIN pos_orders p ON c.pos_order_id = p.id
    WHERE 1=1
  `;
  const params = [];
  if (search && search.trim()) {
    const s = `%${search.trim()}%`;
    sql += ` AND (c.buyer_name LIKE ? OR c.buyer_phone LIKE ? OR CAST(p.invoice_number AS TEXT) LIKE ?)`;
    params.push(s, s, s);
  }
  sql += ` ORDER BY c.created_at DESC LIMIT 200`;

  db.all(sql, params, (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    res.json({ debtors: rows || [] });
  });
});

app.post("/api/debtors", authenticateToken, (req, res) => {
  const { buyer_name, buyer_phone, total_amount, amount_paid, promised_date, notes } = req.body;
  if (!buyer_name || !buyer_name.trim()) return res.status(400).json({ error: "Customer/Debtor name is required" });

  const total = parseFloat(total_amount) || 0;
  const paid = parseFloat(amount_paid) || 0;
  const balance = total - paid;

  db.run(
    `INSERT INTO credit_records (buyer_name, buyer_phone, pos_order_id, total_amount, amount_paid, balance, promised_date)
     VALUES (?, ?, 0, ?, ?, ?, ?)`,
    [buyer_name.trim(), buyer_phone || "", total, paid, balance, promised_date || null],
    function (err) {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ id: this.lastID, message: "Debtor record created successfully" });
    }
  );
});

// ==== CREDITORS API (Accounts Payable / Suppliers) ====
app.get("/api/creditors", authenticateToken, (req, res) => {
  const { search, status } = req.query;
  let sql = `SELECT * FROM creditors WHERE 1=1`;
  const params = [];
  if (status && status !== "ALL") {
    sql += ` AND status = ?`;
    params.push(status);
  }
  if (search && search.trim()) {
    const s = `%${search.trim()}%`;
    sql += ` AND (supplier_name LIKE ? OR contact_person LIKE ? OR phone LIKE ? OR invoice_no LIKE ?)`;
    params.push(s, s, s, s);
  }
  sql += ` ORDER BY created_at DESC LIMIT 150`;

  db.all(sql, params, (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    res.json({ creditors: rows || [] });
  });
});

app.post("/api/creditors", authenticateToken, (req, res) => {
  const { supplier_name, contact_person, phone, invoice_no, total_amount, amount_paid, due_date, notes } = req.body;
  if (!supplier_name || !supplier_name.trim()) {
    return res.status(400).json({ error: "Supplier name is required" });
  }

  const total = parseFloat(total_amount) || 0;
  const paid = parseFloat(amount_paid) || 0;
  const balance = Math.max(0, total - paid);
  const status = balance <= 0 ? "PAID" : "PENDING";

  db.run(
    `INSERT INTO creditors (supplier_name, contact_person, phone, invoice_no, total_amount, amount_paid, balance, due_date, status, notes)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [supplier_name.trim(), contact_person || "", phone || "", invoice_no || "", total, paid, balance, due_date || null, status, notes || ""],
    function (err) {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ id: this.lastID, message: "Creditor / Supplier bill registered successfully" });
    }
  );
});

app.post("/api/creditors/pay", authenticateToken, (req, res) => {
  const { creditor_id, amount_paid, note } = req.body;
  const payAmt = parseFloat(amount_paid) || 0;
  if (!creditor_id || payAmt <= 0) {
    return res.status(400).json({ error: "Creditor ID and valid payment amount required" });
  }

  db.get("SELECT * FROM creditors WHERE id = ?", [creditor_id], (err, row) => {
    if (err || !row) return res.status(404).json({ error: "Creditor not found" });

    const newPaid = (parseFloat(row.amount_paid) || 0) + payAmt;
    const newBalance = Math.max(0, (parseFloat(row.total_amount) || 0) - newPaid);
    const newStatus = newBalance <= 0 ? "PAID" : "PARTIAL";

    db.run(
      "UPDATE creditors SET amount_paid = ?, balance = ?, status = ? WHERE id = ?",
      [newPaid, newBalance, newStatus, creditor_id],
      function (updErr) {
        if (updErr) return res.status(500).json({ error: updErr.message });

        // Record expense in transactions
        db.run(
          "INSERT INTO transactions (amount, type, description, recorded_by) VALUES (?, 'EXPENSE', ?, ?)",
          [payAmt, `Supplier Payment to ${row.supplier_name}${note ? ' - ' + note : ''}`, req.user ? req.user.id : null],
          () => {}
        );

        res.json({ message: `Payment of ${payAmt.toLocaleString()} recorded for ${row.supplier_name}`, balance: newBalance });
      }
    );
  });
});

// ==== POS CHECKOUT COMPATIBILITY WRAPPER ====
// ============================================================
// CHECKOUT STUB — /api/pos/orders forwards here directly
// The real checkout logic lives in app.post("/api/checkout") below.
// We use a lightweight promise bridge so we can call it without
// relying on the fragile app._router.stack introspection.
// ============================================================
let _checkoutCoreHandler = null; // set once app.post("/api/checkout") is registered

app.post("/api/pos/orders", authenticateToken, async (req, res) => {
  // If the user's role cannot sell (e.g. Waiter who can only add orders), check if save/kitchen only
  const userPerms = req.user.permissions || {};
  const isSaveOnly = req.body.save_order_only || req.body.send_kitchen_only;

  if (!isSaveOnly && userPerms.can_sell === 0 && !["admin", "manager", "cashier", "ceo", "tech"].includes((req.user.role || "").toLowerCase())) {
    return res.status(403).json({ error: "Access Denied: Your assigned role cannot process payments or complete sales." });
  }

  const {
    cart,
    total_amount,
    payment_method = "CASH",
    amount_paid,
    buyer_name,
    buyer_phone,
    remarks,
    print_kitchen,
    table_label
  } = req.body;

  const items = (cart || []).map(item => ({
    id: item.id,
    product_id: item.id,
    name: item.name,
    product_name: item.name,
    price: item.price,
    track_stock: item.track_stock,
    qty: item.qty || 1,
    quantity: item.qty || 1,
    total: (item.price || 0) * (item.qty || 1)
  }));

  // If send to kitchen was requested, generate kitchen token
  if (print_kitchen && items.length > 0) {
    const summary = items.map(i => `${i.qty}x ${i.name}`).join(", ");
    db.get("SELECT COALESCE(MAX(token_number), 0) + 1 as next_token FROM kitchen_tokens WHERE DATE(created_at) = CURRENT_DATE", [], (err, row) => {
      const tokenNum = (row && row.next_token) ? parseInt(row.next_token) : 1;
      const tokenCode = `KT-${String(tokenNum).padStart(3, "0")}`;
      db.run(
        `INSERT INTO kitchen_tokens (token_number, token_code, table_label, server_name, items_summary, notes, status)
         VALUES (?, ?, ?, ?, ?, ?, 'PENDING')`,
        [tokenNum, tokenCode, table_label || "Terminal 1", req.user ? (req.user.name || req.user.username) : "Staff", summary, remarks || ""],
        () => {}
      );
    });
  }

  // Build checkout-compatible req.body and call handleCheckout directly (no router introspection)
  const checkoutReq = {
    ...req,
    body: {
      total_amount: total_amount || items.reduce((sum, i) => sum + (i.price * i.qty), 0),
      items: items,
      payment_method: payment_method,
      amount_paid: amount_paid || total_amount,
      buyer_name: buyer_name || "Walk-in Customer",
      buyer_phone: buyer_phone || "",
      served_by: req.user ? (req.user.name || req.user.username) : "Staff",
      waiter_id: req.user ? req.user.id : null,
      client_uuid: req.body.client_uuid || `pos-${Date.now()}`
    }
  };

  // Forward directly to the registered checkout handler
  if (_checkoutCoreHandler) {
    return _checkoutCoreHandler(checkoutReq, res);
  } else {
    return res.status(503).json({ error: "Checkout system initializing, please try again." });
  }
});

// ==== ACTIVE SHIFT FOR POS APP ====
app.get("/api/active-shift", authenticateToken, (req, res) => {
  ensureCashierShiftsSchema(() => {
    const cashierId = req.user.id;
    db.get(
      "SELECT * FROM cashier_shifts WHERE cashier_id = ? AND status = 'OPEN' AND end_time IS NULL ORDER BY id DESC LIMIT 1",
      [cashierId],
      async (err, openShift) => {
        if (err) return res.status(500).json({ error: err.message });
        if (!openShift) {
          return res.json({
            has_active_shift: false,
            start_cash: 0,
            cash_sales: 0,
            momo_sales: 0,
            cash_in: 0,
            expenses: 0,
            cashier_name: req.user.name || "Cashier"
          });
        }

        try {
          const summary = await computeShiftSummary(openShift.start_time, null, openShift.start_cash, null, cashierId);
          res.json({
            has_active_shift: true,
            id: openShift.id,
            start_time: openShift.start_time,
            cashier_id: openShift.cashier_id,
            cashier_name: openShift.cashier_name || req.user.name || "Cashier",
            register_name: openShift.register_name || "Register",
            ...summary
          });
        } catch (e) {
          res.json({
            has_active_shift: true,
            id: openShift.id,
            start_cash: openShift.start_cash || 0,
            cash_sales: openShift.cash_sales || 0,
            momo_sales: openShift.momo_sales || 0,
            cash_in: openShift.cash_in || 0,
            expenses: openShift.expenses || 0,
            cashier_name: openShift.cashier_name || req.user.name || "Cashier",
            register_name: openShift.register_name || "Register"
          });
        }
      }
    );
  });
});

app.get("/api/orders/pending", authenticateToken, (req, res) => {
  db.all(
    `SELECT p.*, e.username as cashier_username, e.first_name as cashier_first_name
     FROM pos_orders p
     LEFT JOIN employees e ON p.cashier_id = e.id
     WHERE p.payment_method IN ('COD', 'INVOICE', 'PENDING')
     ORDER BY p.order_date DESC LIMIT 50`,
    [],
    (err, rows) => {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ orders: rows || [] });
    }
  );
});

// 3. Attendance
app.get("/api/attendance", authenticateToken, (req, res) => {
  const schema = getSchema();
  const cached = getCache(schema, "attendance");
  if (cached) return res.json(cached);
  const query = `
        SELECT a.id, a.employee_id, e.first_name, e.last_name, a.scan_time, a.scan_type, a.status 
        FROM attendance_logs a 
        JOIN employees e ON a.employee_id = e.id 
        ORDER BY a.scan_time DESC LIMIT 50`;
  db.all(query, [], (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    const result = { attendance: rows };
    setCache(schema, "attendance", result, 15); // 15s TTL â€” changes frequently
    res.json(result);
  });
});

app.get("/api/attendance/present", authenticateToken, (req, res) => {
  // Pure Log Logic: An employee is present ONLY if their LATEST scan in the history is an 'IN'
  const sql = `
        SELECT e.id, e.first_name, e.last_name, e.role, a.scan_time as login_time
        FROM employees e
        JOIN attendance_logs a ON e.id = a.employee_id
        WHERE a.id = (
            SELECT MAX(id) FROM attendance_logs WHERE employee_id = e.id
        )
        AND a.scan_type = 'IN'
        AND e.is_active = 1
    `;
  db.all(sql, [], (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    res.json({ present_staff: rows });
  });
});

app.post("/api/scan/global", authenticateToken, (req, res) => {
  let { code } = req.body;
  if (!code) return res.status(400).json({ error: "No code provided" });

  code = code.trim();
  // Normalize code: remove EMP- prefix if present for ID lookup
  const idOnly = code.replace(/^EMP-/i, "");

  // 1. Check if it's an employee (searching by ID, employee_code, or normalized ID)
  db.get(
    "SELECT * FROM employees WHERE id = ? OR employee_code = ? OR id = ?",
    [code, code, idOnly],
    (err, emp) => {
      if (err) return res.status(500).json({ error: err.message });
      if (emp) {
        if (emp.is_active === 0)
          return res.status(403).json({ error: "Staff account is inactive." });

        // Auto-toggle Attendance Logic
        const localTime = new Date().toISOString();
        const newStatus = emp.is_present === 1 ? 0 : 1;
        const scanType = newStatus === 1 ? "IN" : "OUT";

        db.run(
          "INSERT INTO attendance_logs (employee_id, scan_time, scan_type, status) VALUES (?, ?, ?, ?)",
          [emp.id, localTime, scanType, "SUCCESS"],
          function (err) {
            if (err) return res.status(500).json({ error: err.message });
            db.run(
              "UPDATE employees SET is_present = ? WHERE id = ?",
              [newStatus, emp.id],
              (err) => {
                emitAndBust("attendance", "attendance");
                res.json({
                  type: "EMPLOYEE",
                  message: `${scanType === "IN" ? "[OK] Clocked IN" : "[STOP] Clocked OUT"}: ${emp.first_name}`,
                  name: emp.first_name,
                  action: scanType,
                });
              },
            );
          },
        );
      } else {
        // 2. Check if it's a product
        const prodSql = `
                SELECT p.* FROM products p
                LEFT JOIN product_barcodes pb ON p.id = pb.product_id
                WHERE p.barcode = ? 
                OR pb.barcode = ?
                OR (p.barcode_end IS NOT NULL AND p.barcode_end != '' AND CAST(? AS BIGINT) BETWEEN CAST(p.barcode AS BIGINT) AND CAST(p.barcode_end AS BIGINT))
                LIMIT 1
            `;
        db.get(prodSql, [code, code, code], (err, product) => {
          if (err) return res.status(500).json({ error: err.message });
          if (product) {
            res.json({ type: "PRODUCT", data: product });
          } else {
            res.status(404).json({ error: "Barcode not recognized." });
          }
        });
      }
    },
  );
});

app.post("/api/attendance/manual-out", authenticateToken, (req, res) => {
  const { employee_id } = req.body;
  if (!employee_id)
    return res.status(400).json({ error: "Employee ID required" });

  db.get(
    "SELECT first_name FROM employees WHERE id = ?",
    [employee_id],
    (err, row) => {
      if (err || !row)
        return res.status(404).json({ error: "Staff not found" });

      const localTime = new Date().toISOString();

      db.run(
        "INSERT INTO attendance_logs (employee_id, scan_time, scan_type, status) VALUES (?, ?, ?, ?)",
        [employee_id, localTime, "OUT", "SUCCESS"],
        function (err) {
          if (err) return res.status(500).json({ error: err.message });
          db.run(
            "UPDATE employees SET is_present = 0 WHERE id = ?",
            [employee_id],
            (err) => {
              if (err) console.error("DB Update Error:", err);
              emitAndBust("attendance", "attendance");
              res.json({ message: `[STOP] Clocked OUT: ${row.first_name}` });
            },
          );
        },
      );
    },
  );
});

// 4. SME Transactions
app.get("/api/transactions", authenticateToken, (req, res) => {
  const { type, limit, search, start_date, end_date } = req.query;
  const whereClauses = [];
  const params = [];

  if (type && type !== "ALL") {
    const types = type.split(",").map((t) => t.trim().toUpperCase());
    const hasCashIn = types.includes("CASH_IN") || types.includes("FLOAT_IN");
    if (hasCashIn) {
      whereClauses.push(`(t.type IN (${types.map(() => "?").join(",")}) OR (t.type = 'INCOME' AND (
        LOWER(t.description) LIKE '%cash in%' OR 
        LOWER(t.description) LIKE '%cash-in%' OR 
        LOWER(t.description) LIKE '%float%' OR 
        LOWER(t.description) LIKE '%drawer%' OR 
        LOWER(t.description) LIKE '%top up%' OR 
        LOWER(t.description) LIKE '%top-up%' OR 
        LOWER(t.description) LIKE '%addition%'
      )))`);
    } else {
      whereClauses.push(`t.type IN (${types.map(() => "?").join(",")})`);
    }
    params.push(...types);
  }

  if (search && search.trim()) {
    const s = `%${search.trim()}%`;
    whereClauses.push(`(
      CAST(COALESCE(t.receipt_no, t.id) AS TEXT) LIKE ? OR
      LOWER(t.description) LIKE LOWER(?) OR
      LOWER(COALESCE(po.buyer_name, '')) LIKE LOWER(?) OR
      LOWER(COALESCE(po.served_by, '')) LIKE LOWER(?) OR
      CAST(t.amount AS TEXT) LIKE ?
    )`);
    params.push(s, s, s, s, s);
  }

  if (start_date) {
    whereClauses.push(`DATE(t.transaction_date) >= DATE(?)`);
    params.push(start_date);
  }
  if (end_date) {
    whereClauses.push(`DATE(t.transaction_date) <= DATE(?)`);
    params.push(end_date);
  }

  const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(" AND ")}` : "";
  const limitSql = limit ? `LIMIT ${parseInt(limit)}` : "LIMIT 250";
  const receiptNoCol = "COALESCE(t.receipt_no, t.id) AS receipt_no";

  db.all(
    `
        SELECT t.*,
               po.id AS pos_order_id,
               po.invoice_number AS order_invoice_number,
               po.total_amount AS order_total_amount,
               po.buyer_name AS order_buyer_name,
               po.buyer_phone AS order_buyer_phone,
               po.served_by AS order_served_by,
               po.payment_method AS order_payment_method,
               po.amount_paid AS order_amount_paid,
               CASE 
                 WHEN po.served_by IS NOT NULL AND TRIM(po.served_by) != '' THEN po.served_by
                 WHEN t.recorded_by = 9999 THEN 'System Technician' 
                 ELSE COALESCE(NULLIF(CAST(e.nickname AS TEXT),''), e.first_name || ' ' || e.last_name) 
               END AS recorded_by_name,
               ${receiptNoCol}
        FROM transactions t 
        LEFT JOIN employees e ON t.recorded_by = e.id 
        LEFT JOIN pos_orders po ON po.transaction_id = t.id
        ${whereSql}
        ORDER BY t.transaction_date DESC, t.id DESC
        ${limitSql}
    `,
    params,
    (err, rows) => {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ transactions: rows || [] });
    },
  );
});

// ==== RECEIPT DETAILS API WITH ORDER ITEMS ====
app.get("/api/receipt/details/:id", authenticateToken, (req, res) => {
  const identifier = req.params.id;
  // Match by receipt_no, transaction_id, or pos_orders.id
  db.get(
    `SELECT t.*,
            po.id AS pos_order_id,
            po.invoice_number AS order_invoice_number,
            po.total_amount AS order_total_amount,
            po.buyer_name AS order_buyer_name,
            po.buyer_phone AS order_buyer_phone,
            po.served_by AS order_served_by,
            po.payment_method AS order_payment_method,
            po.amount_paid AS order_amount_paid,
            po.discount_amount AS order_discount_amount,
            po.split_cash_amount,
            po.split_second_amount,
            po.split_second_method,
            COALESCE(NULLIF(po.split_first_method, ''), 'CASH') AS split_first_method,
            CASE 
              WHEN po.served_by IS NOT NULL AND TRIM(po.served_by) != '' THEN po.served_by
              WHEN t.recorded_by = 9999 THEN 'System Technician' 
              ELSE COALESCE(NULLIF(CAST(e.nickname AS TEXT),''), e.first_name || ' ' || e.last_name) 
            END AS recorded_by_name,
            COALESCE(t.receipt_no, t.id) AS receipt_no
     FROM transactions t
     LEFT JOIN employees e ON t.recorded_by = e.id
     LEFT JOIN pos_orders po ON po.transaction_id = t.id
     WHERE t.id = ? OR t.receipt_no = ? OR po.id = ? OR po.invoice_number = ?
     LIMIT 1`,
    [identifier, identifier, identifier, identifier],
    (err, tx) => {
      if (err) return res.status(500).json({ error: err.message });
      if (!tx) {
        // Fallback: check pos_orders directly
        return db.get(
          `SELECT po.*,
                  po.id AS pos_order_id,
                  po.total_amount AS order_total_amount,
                  po.buyer_name AS order_buyer_name,
                  po.buyer_phone AS order_buyer_phone,
                  po.served_by AS order_served_by,
                  po.payment_method AS order_payment_method,
                  po.amount_paid AS order_amount_paid,
                  COALESCE(po.invoice_number, po.id) AS receipt_no,
                  po.order_date AS transaction_date
           FROM pos_orders po
           WHERE po.id = ? OR po.invoice_number = ?
           LIMIT 1`,
          [identifier, identifier],
          (poErr, po) => {
            if (poErr) return res.status(500).json({ error: poErr.message });
            if (!po) return res.status(404).json({ error: "Receipt or transaction not found" });
            db.all("SELECT * FROM order_items WHERE pos_order_id = ?", [po.id], (itemErr, items) => {
              po.items = items || [];
              res.json({ receipt: po });
            });
          }
        );
      }

      if (tx.pos_order_id) {
        db.all(
          `SELECT * FROM order_items WHERE pos_order_id = ?`,
          [tx.pos_order_id],
          (itemErr, items) => {
            if (itemErr) return res.status(500).json({ error: itemErr.message });
            tx.items = items || [];
            res.json({ receipt: tx });
          }
        );
      } else {
        tx.items = [];
        res.json({ receipt: tx });
      }
    }
  );
});

app.post("/api/transactions", authenticateToken, (req, res) => {
  const { amount, type, description, recorded_by, transaction_date } = req.body;
  const userRole = (req.user && req.user.role ? req.user.role : "").toUpperCase();
  // ONLY CASHIER can record expenses from the till
  const canRecordExpense = userRole === "CASHIER" || req.user.name === "System Technician";
  if (type === "EXPENSE" && !canRecordExpense) {
    return res.status(403).json({ error: "Only the cashier on duty can record cash expenses from the till." });
  }
  const dateToRecord = transaction_date
    ? new Date(transaction_date).toISOString()
    : new Date().toISOString();
  db.run(
    "INSERT INTO transactions (amount, type, description, recorded_by, transaction_date) VALUES (?, ?, ?, ?, ?)",
    [amount, type, description, recorded_by || req.user.id, dateToRecord],
    function (err) {
      if (err) return res.status(500).json({ error: err.message });
      emitAndBust("transactions", "finance_summary");
      res.json({ id: this.lastID, message: "Transaction recorded" });
    },
  );
});

app.delete("/api/transactions/:id", authenticateToken, async (req, res) => {
  // Allowed roles for deletion: Tech, 000 Admins, Cashiers, Supervisors, Managers, HR, CEO
  const userRole = (req.user && req.user.role ? String(req.user.role) : "").trim().toUpperCase();
  const userName = req.user ? (req.user.name || "") : "";
  const isTech = userRole === "TECH" || userName === "System Technician";
  const is000Admin = req.user && req.user.prefix && String(req.user.prefix).endsWith("000");
  const isCashier = userRole.includes("CASHIER") || userRole === "KIOSK";
  const isSupervisor = userRole.includes("SUPERVISOR");
  const isManager = userRole.includes("MANAGER");
  const isManagerOrSupervisor = ["MANAGER", "SUPERVISOR", "HR", "CEO", "ADMIN"].includes(userRole) || isSupervisor || isManager;
  const hasFinancePermission = Boolean(req.user && req.user.permissions && req.user.permissions.can_see_sme);

  if (!isTech && !is000Admin && !isCashier && !isManagerOrSupervisor && !hasFinancePermission) {
    return res.status(403).json({
      error: "Forbidden: You do not have permission to delete transactions.",
    });
  }
  
  const { id } = req.params;
  const numericId = parseInt(id, 10);
  if (isNaN(numericId)) {
    return res.status(400).json({ error: "Invalid transaction ID" });
  }
  
  try {
    const deletedPosOrderIds = [];
    await db.withTransaction(async (q) => {

      // 1. Find the pos_order(s) linked to this transaction
      const posOrderRes = await q("SELECT id FROM pos_orders WHERE transaction_id = ?", [numericId]);
      if (posOrderRes.rows && posOrderRes.rows.length > 0) {
        for (const poRow of posOrderRes.rows) {
          const posOrderId = poRow.id;
          deletedPosOrderIds.push(posOrderId);
          
          // 2. Fetch order items to return stock
          const itemsRes = await q(
            "SELECT oi.product_id, oi.qty, p.track_stock FROM order_items oi LEFT JOIN products p ON p.id = oi.product_id WHERE oi.pos_order_id = ?",
            [posOrderId]
          );
          if (itemsRes.rows && itemsRes.rows.length > 0) {
            for (let item of itemsRes.rows) {
              if (!item.product_id || item.track_stock === 0) continue; // Made-to-order or custom: no stock to restore
              await q("UPDATE products SET stock = stock + ? WHERE id = ?", [item.qty, item.product_id]);
            }
          }
          
          // 3. Delete from pos_orders, order_items, credit_records, and deliveries
          await q("DELETE FROM order_items WHERE pos_order_id = ?", [posOrderId]);
          await q("DELETE FROM credit_records WHERE pos_order_id = ?", [posOrderId]).catch(() => {});
          await q("DELETE FROM pos_orders WHERE id = ?", [posOrderId]);
          await q("DELETE FROM deliveries WHERE order_id = ? OR pos_order_id = ?", [posOrderId, posOrderId]).catch(() => {});
        }
      }
      
      // Clean up linked tables
      await q("DELETE FROM sold_barcodes WHERE transaction_id = ?", [numericId]).catch(() => {});
      await q("DELETE FROM deliveries WHERE order_id = ? OR pos_order_id = ?", [numericId, numericId]).catch(() => {});

      // 4. Delete the transaction itself
      await q("DELETE FROM transactions WHERE id = ?", [numericId]);
      await q("INSERT OR IGNORE INTO recycled_transaction_ids (id) VALUES (?)", [numericId]).catch(() => {});
    });

    const currentSchema = getSchema();
    emitAndBust("transactions", "finance_summary");
    emitToTenant(currentSchema, "db_updated", { module: "products" }); // update stock on clients
    emitToTenant(currentSchema, "db_updated", {
      module: "deliveries",
      action: "delete",
      transaction_id: Number(id),
      pos_order_id: deletedPosOrderIds[0] || null,
      pos_order_ids: deletedPosOrderIds,
    });
    emitToTenant(currentSchema, "db_updated", {
      module: "pos",
      action: "delete",
      transaction_id: Number(id),
      pos_order_id: deletedPosOrderIds[0] || null,
      pos_order_ids: deletedPosOrderIds,
    });
    emitToTenant(currentSchema, "order_deleted", {
      transaction_id: Number(id),
      pos_order_id: deletedPosOrderIds[0] || null,
      pos_order_ids: deletedPosOrderIds,
    });
    res.json({
      message: "Transaction successfully deleted and stock returned.",
      pos_order_id: deletedPosOrderIds[0] || null,
      pos_order_ids: deletedPosOrderIds,
    });
  } catch (err) {
    console.error("Error deleting transaction " + id + ":", err);
    const statusCode = err.message.includes("Access denied") ? 403 : 500;
    res.status(statusCode).json({ error: err.message });
  }
});

app.get("/api/system/autostart", authenticateToken, (req, res) => {
  if (req.user.name !== "System Technician")
    return res.status(403).json({ error: "Forbidden" });
  const startupPath = path.join(
    process.env.APPDATA || "",
    "Microsoft",
    "Windows",
    "Start Menu",
    "Programs",
    "Startup",
    "JomishSuite.lnk",
  );
  const psCommand = `Test-Path '${startupPath}'`;
  exec(`powershell.exe -NoProfile -Command "${psCommand}"`, (error, stdout) => {
    const isEnabled = stdout.trim() === "True";
    res.json({ enabled: isEnabled });
  });
});

// Tech User Management
app.get("/api/system/tech_users", authenticateToken, (req, res) => {
  if (req.user.id !== 9999) return res.status(403).json({ error: "Forbidden" });
  asyncLocalStorage.run("public", () => {
    db.all(
      "SELECT id, username, created_at FROM tech_users",
      [],
      (err, rows) => {
        if (err) return res.status(500).json({ error: err.message });
        res.json({ tech_users: rows || [] });
      },
    );
  });
});

app.post("/api/system/tech_users", authenticateToken, async (req, res) => {
  if (req.user.id !== 9999) return res.status(403).json({ error: "Forbidden" });
  const { username, password } = req.body;
  if (!username || !password)
    return res.status(400).json({ error: "Username and password required" });

  try {
    const hash = await bcrypt.hash(password, 10);
    asyncLocalStorage.run("public", () => {
      db.run(
        "INSERT INTO tech_users (username, password) VALUES (?, ?)",
        [username, hash],
        function (err) {
          if (err) {
            if (err.message.includes("UNIQUE"))
              return res.status(400).json({ error: "Username already exists" });
            return res.status(500).json({ error: err.message });
          }
          res.json({ message: "Tech user created successfully" });
        },
      );
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.delete("/api/system/tech_users/:id", authenticateToken, (req, res) => {
  if (req.user.id !== 9999) return res.status(403).json({ error: "Forbidden" });
  asyncLocalStorage.run("public", () => {
    db.get(
      "SELECT username FROM tech_users WHERE id = ?",
      [req.params.id],
      (err, row) => {
        if (err) return res.status(500).json({ error: err.message });
        if (!row) return res.status(404).json({ error: "Not found" });
        if (row.username === req.user.name) {
          return res
            .status(400)
            .json({ error: "Cannot delete the currently logged-in account" });
        }
        if (row.username === "tech") {
          return res
            .status(400)
            .json({ error: "Cannot delete the primary tech account" });
        }
        db.run(
          "DELETE FROM tech_users WHERE id = ?",
          [req.params.id],
          (err) => {
            if (err) return res.status(500).json({ error: err.message });
            res.json({ message: "Tech user deleted" });
          },
        );
      },
    );
  });
});

// ============================================================
// TECH HUB — Multi-Tenant Company Management API
// All endpoints require TECH role (id = 9999)
// ============================================================

function requireTech(req, res, next) {
  if (req.user && (req.user.id === 9999 || req.user.role === "TECH"))
    return next();
  return res.status(403).json({ error: "Tech access only." });
}

// GET /api/tech/tenants — list all provisioned company schemas
app.get(
  "/api/tech/tenants",
  authenticateToken,
  requireTech,
  async (req, res) => {
    try {
      const client = await (db.acquireClientWithRetry ? db.acquireClientWithRetry() : db.pool.connect());
      let tenants = [];
      try {
        // Primary source: read the master companies registry in the public schema
        const regResult = await client.query(
          `SET search_path TO public; SELECT prefix, name, status, created_at FROM companies ORDER BY created_at DESC`
        );
        // pg returns array of results for multi-statement — take the last one (SELECT)
        const regRows = (Array.isArray(regResult) ? regResult[regResult.length - 1] : regResult).rows || [];

        if (regRows.length > 0) {
          tenants = regRows.map(row => ({
            prefix: (row.prefix || "").toUpperCase(),
            schema: `t_${(row.prefix || "").toLowerCase()}`,
            company_name: row.name || (row.prefix || "").toUpperCase(),
            status: row.status || "ACTIVE",
            created_at: row.created_at,
          }));
        } else {
          // Fallback: scan pg schemas directly (for legacy setups without companies table)
          const schemaResult = await client.query(
            `SELECT schema_name FROM information_schema.schemata WHERE schema_name LIKE 't\\_%' ESCAPE '\\' ORDER BY schema_name`
          );
          const schemas = schemaResult.rows.map(r => r.schema_name);
          client.release();

          tenants = await Promise.all(
            schemas.map(async (schema) => {
              const prefix = schema.replace(/^t_/, "").toUpperCase();
              try {
                const c = await (db.acquireClientWithRetry ? db.acquireClientWithRetry() : db.pool.connect());
                try {
                  await c.query(`SET search_path TO "${schema}", public`);
                  const r = await c.query(
                    `SELECT setting_value FROM app_settings WHERE setting_key = 'business_name' LIMIT 1`
                  );
                  const nameRow = r.rows && r.rows[0];
                  return { prefix, schema, company_name: nameRow ? nameRow.setting_value : prefix, status: "ACTIVE" };
                } finally {
                  c.release();
                }
              } catch (e) {
                return { prefix, schema, company_name: prefix, status: "ACTIVE" };
              }
            })
          );
          res.json({ tenants });
          return;
        }
      } finally {
        // Only release if not already released in fallback path
        try { client.release(); } catch (_) {}
      }

      res.json({ tenants });
    } catch (e) {
      console.error("[GET /tech/tenants] Error:", e.message);
      res.status(500).json({ error: e.message });
    }
  },
);


// POST /api/tech/tenant — provision a new company portal
app.post(
  "/api/tech/tenant",
  authenticateToken,
  requireTech,
  async (req, res) => {
    const { company_name, prefix, admin_name, admin_title, email, password } = req.body;
    if (!company_name || !prefix || !email || !password)
      return res
        .status(400)
        .json({ error: "Missing required admin/company fields." });
    if (!/^[A-Z]{3,5}$/.test(prefix.toUpperCase()))
      return res
        .status(400)
        .json({ error: "Prefix must be 3-5 capital letters." });

    const normalPrefix = prefix.toUpperCase();
    const schemaName = "t_" + normalPrefix.toLowerCase();

    try {
      // 1. Create Postgres schema + all tables via existing helper
      await db.createCompanySchema(normalPrefix.toLowerCase());

      // Wait a bit longer for initDb() migrations to settle
      await new Promise((r) => setTimeout(r, 3000));

      // 2. Save company settings and create admin in the new schema
      const client = await (db.acquireClientWithRetry ? db.acquireClientWithRetry() : db.pool.connect());
      try {
        await client.query(`BEGIN`);
        await client.query(`SET search_path TO "${schemaName}", public`);
        await client.query(
          `INSERT INTO app_settings (setting_key, setting_value) VALUES ($1, $2) ON CONFLICT (setting_key) DO UPDATE SET setting_value = $2`,
          ["business_name", company_name],
        );
        await client.query(
          `INSERT INTO app_settings (setting_key, setting_value) VALUES ($1, $2) ON CONFLICT (setting_key) DO UPDATE SET setting_value = $2`,
          ["company_prefix", normalPrefix],
        );

        // Register this company in the public schema's companies table
        await client.query(`SET search_path TO public`);
        await client.query(`
          CREATE TABLE IF NOT EXISTS companies (
            id SERIAL PRIMARY KEY,
            prefix TEXT UNIQUE,
            name TEXT,
            status TEXT DEFAULT 'ACTIVE',
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
          )
        `);
        await client.query(
          `INSERT INTO companies (prefix, name, status) VALUES ($1, $2, 'ACTIVE') ON CONFLICT (prefix) DO NOTHING`,
          [normalPrefix, company_name]
        );
        await client.query(`SET search_path TO "${schemaName}", public`);

        // 3. Create the Admin account
        const defaultHash = await bcrypt.hash(password, 10);
        
        // Split admin_name into first and last name if possible
        const nameParts = admin_name ? admin_name.split(' ') : ['Admin'];
        const firstName = nameParts[0];
        const lastName = nameParts.length > 1 ? nameParts.slice(1).join(' ') : '';

        // Delete existing employee with this email first (in case of partial failure / retry)
        await client.query(`DELETE FROM employees WHERE LOWER(email) = LOWER($1)`, [email]);
        
        // Now insert fresh — no ON CONFLICT DO NOTHING that would silently drop the row
        const insertResult = await client.query(
          `INSERT INTO employees (first_name, last_name, username, email, password, role, is_active, can_see_sme, can_see_dashboard, can_see_pos)
                   VALUES ($1, $2, $3, $4, $5, $6, 1, 1, 1, 1)
                   RETURNING id`,
          [
            firstName,
            lastName,
            email,
            email,
            defaultHash,
            admin_title || "Admin",
          ],
        );

        if (!insertResult.rows || insertResult.rows.length === 0) {
          throw new Error("Admin user was not created in the new schema. Please try again.");
        }
        await client.query(`COMMIT`);
        console.log(`[TECH] Created company ${normalPrefix}, admin user id=${insertResult.rows[0].id}, email=${email}`);
      } catch (err) {
        await client.query(`ROLLBACK`);
        throw err;
      } finally {
        client.release();
      }

      res.json({
        success: true,
        prefix: normalPrefix,
        ceo_login: `${normalPrefix}001`,
        schema: schemaName,
      });
    } catch (e) {
      console.error("[TECH] Tenant creation error:", e);
      res.status(500).json({ error: e.message });
    }
  },
);

// POST /api/tech/tenant/:prefix/reset-ceo — reset (or create) a company's CEO password to "password"
app.post(
  "/api/tech/tenant/:prefix/reset-ceo",
  authenticateToken,
  requireTech,
  async (req, res) => {
    const prefix = (req.params.prefix || "").toUpperCase();
    if (!/^[A-Z]{3,5}$/.test(prefix))
      return res.status(400).json({ error: "Invalid prefix." });
    const schemaName = "t_" + prefix.toLowerCase();
    const normalPrefix = prefix; // e.g. "BAO"
    const ceoUsername = `${normalPrefix}001`;
    try {
      const newHash = await bcrypt.hash("password", 10);
      const client = await (db.acquireClientWithRetry ? db.acquireClientWithRetry() : db.pool.connect());
      try {
        await client.query(`SET search_path TO "${schemaName}", public`);

        // Try to update first
        const upd = await client.query(
          `UPDATE employees SET password = $1 WHERE username = $2 AND role = 'CEO'`,
          [newHash, ceoUsername],
        );

        if (upd.rowCount === 0) {
          // CEO row was never created (company was provisioned before the schema fix).
          // Insert it now with the correct column names.
          await client.query(
            `INSERT INTO employees
                        (first_name, last_name, username, email, password, role, is_active,
                         can_see_sme, can_see_dashboard, can_see_pos)
                     VALUES ($1, $2, $3, $4, $5, 'CEO', 1, 1, 1, 1)
                     ON CONFLICT (username) DO UPDATE SET password = EXCLUDED.password`,
            ["CEO", "001", ceoUsername, `${ceoUsername}@jomish.local`, newHash],
          );
          console.log(
            `[TECH] CEO account ${ceoUsername} was missing — created in ${schemaName}.`,
          );
        }
      } finally {
        client.release();
      }
      res.json({
        success: true,
        message: `CEO password for ${ceoUsername} reset to "password".`,
      });
    } catch (e) {
      console.error("[TECH] reset-ceo error:", e);
      res.status(500).json({ error: e.message });
    }
  },
);

app.post("/api/system/autostart", authenticateToken, (req, res) => {
  if (req.user.name !== "System Technician")
    return res.status(403).json({ error: "Forbidden" });
  const { enable } = req.body;
  const startupPath = path.join(
    process.env.APPDATA || "",
    "Microsoft",
    "Windows",
    "Start Menu",
    "Programs",
    "Startup",
    "JomishSuite.lnk",
  );
  const targetScript = path.resolve(APP_BASE_DIR, "Start_Jomish_Suite.vbs");
  const workDir = APP_BASE_DIR;

  let psCommand = "";
  if (enable) {
    psCommand = `$WshShell = New-Object -comObject WScript.Shell; $Shortcut = $WshShell.CreateShortcut('${startupPath}'); $Shortcut.TargetPath = 'wscript.exe'; $Shortcut.Arguments = '//B "${targetScript}"'; $Shortcut.WorkingDirectory = '${workDir}'; $Shortcut.WindowStyle = 7; $Shortcut.Save();`;
  } else {
    psCommand = `if (Test-Path '${startupPath}') { Remove-Item '${startupPath}' }`;
  }

  exec(`powershell.exe -NoProfile -Command "${psCommand}"`, (error) => {
    if (error) return res.status(500).json({ error: error.message });
    res.json({
      message: enable ? "Auto-start enabled." : "Auto-start disabled.",
    });
  });
});

app.post("/api/system/create-shortcut", authenticateToken, (req, res) => {
  if (req.user.name !== "System Technician")
    return res.status(403).json({ error: "Forbidden" });
  const desktopPath = path.join(
    process.env.USERPROFILE || process.env.HOME || "",
    "Desktop",
    "Jomish Suite.lnk",
  );
  const targetScript = path.resolve(APP_BASE_DIR, "Start_Jomish_Suite.vbs");
  const iconPath = path.resolve(APP_BASE_DIR, "logo.ico");
  const workDir = APP_BASE_DIR;

  // Use wscript.exe as target so Windows always executes the VBS (not open it in an editor)
  const psCommand = `$WshShell = New-Object -comObject WScript.Shell; $Shortcut = $WshShell.CreateShortcut('${desktopPath}'); $Shortcut.TargetPath = 'wscript.exe'; $Shortcut.Arguments = '//B "${targetScript}"'; $Shortcut.WorkingDirectory = '${workDir}'; $Shortcut.IconLocation = '${iconPath}'; $Shortcut.Save();`;

  exec(`powershell.exe -NoProfile -Command "${psCommand}"`, (error) => {
    if (error) return res.status(500).json({ error: error.message });
    res.json({ message: "Desktop shortcut created successfully!" });
  });
});

app.post("/api/system/set-static-ip", authenticateToken, (req, res) => {
  if (req.user.name !== "System Technician")
    return res.status(403).json({ error: "Forbidden" });
  const scriptPath = path.resolve(APP_BASE_DIR, "scripts", "set_static_ip.ps1");

  // Execute the powershell script which will self-elevate and show its own window
  exec(
    `powershell.exe -NoProfile -ExecutionPolicy Bypass -File "${scriptPath}"`,
    (error) => {
      if (error) {
        console.error("Static IP Script Error:", error);
        // It might return an error code if the user cancels UAC, we just ignore it
      }
    },
  );

  res.json({
    message:
      "Static IP Configuration script launched! Please check for the administrator prompt.",
  });
});

// ==== GET DETECTED SYSTEM PRINTERS (WINDOWS & POS) ====
app.get("/api/system/printers", authenticateToken, (req, res) => {
  const platform = os.platform();
  const presets = [
    { name: "RETSOL RTP-4800", isDefault: false, port: "USB002 (Thermal)", isPreset: true },
    { name: "HSPOS Series", isDefault: false, port: "USB002 (Thermal)", isPreset: true },
    { name: "EPSON TM-T20 / TM-T88", isDefault: false, port: "USB / LAN", isPreset: true },
    { name: "Xprinter XP-80 / XP-58", isDefault: false, port: "USB (Thermal)", isPreset: true },
    { name: "POS-80 / POS-58", isDefault: false, port: "USB Generic", isPreset: true },
    { name: "Standard Windows Default Printer", isDefault: true, port: "System Default", isPreset: true }
  ];

  if (platform === "win32") {
    // Run PowerShell to get list of installed printers and identify default
    const psCmd = `powershell -NoProfile -Command "Get-CimInstance -ClassName Win32_Printer | Select-Object Name, Default, PortName | ConvertTo-Json -Compress"`;
    exec(psCmd, { timeout: 6000 }, (err, stdout) => {
      let printers = [];
      let defaultPrinter = null;

      if (!err && stdout) {
        try {
          const cleanOut = stdout.trim();
          const sIdx = cleanOut.indexOf("[");
          const oIdx = cleanOut.indexOf("{");
          let parsed;
          if (sIdx !== -1) {
            const eIdx = cleanOut.lastIndexOf("]");
            parsed = JSON.parse(cleanOut.slice(sIdx, eIdx + 1));
          } else if (oIdx !== -1) {
            const eIdx = cleanOut.lastIndexOf("}");
            parsed = [JSON.parse(cleanOut.slice(oIdx, eIdx + 1))];
          } else {
            parsed = JSON.parse(cleanOut);
          }
          if (!Array.isArray(parsed)) parsed = [parsed];
          printers = parsed
            .filter(p => p && p.Name)
            .map(p => ({
              name: p.Name,
              isDefault: Boolean(p.Default),
              port: p.PortName || ""
            }));
          const def = printers.find(p => p.isDefault) || printers[0];
          if (def) defaultPrinter = def.name;
        } catch (_) {}
      }

      // If CIM returned nothing, try Get-Printer fallback
      if (printers.length === 0) {
        try {
          const { execSync } = require("child_process");
          const altOut = execSync('powershell -NoProfile -Command "Get-Printer | Select-Object Name, PortName | ConvertTo-Json -Compress"', { timeout: 4000 }).toString().trim();
          const parsed = JSON.parse(altOut);
          const list = Array.isArray(parsed) ? parsed : [parsed];
          printers = list.filter(p => p && p.Name).map(p => ({
            name: p.Name,
            isDefault: false,
            port: p.PortName || ""
          }));
          if (printers[0]) defaultPrinter = printers[0].name;
        } catch (_) {}
      }

      res.json({ printers, defaultPrinter, presets });
    });
  } else {
    // Linux CUPS or Cloud container
    exec("lpstat -a 2>/dev/null", (err, stdout) => {
      const printers = [];
      if (!err && stdout) {
        stdout.split("\n").forEach(line => {
          const parts = line.split(" ");
          if (parts[0]) printers.push({ name: parts[0], isDefault: false });
        });
      }
      res.json({ printers, defaultPrinter: printers[0] ? printers[0].name : null, presets });
    });
  }
});

app.post("/api/system/print-raw", authenticateToken, (req, res) => {
  const { receiptText, receiptData, printerName, paperWidth } = req.body;
  if (!receiptText && !receiptData)
    return res.status(400).json({ error: "No receipt data provided" });

  const platform = os.platform();

  try {
    let targetPrinter = (printerName || "").trim();

    // Determine characters per line: 32 chars fits 58mm roll (standard safe width); 42-48 for 80mm
    const cols = (paperWidth === 80 || paperWidth === "80mm" || /80|t20|tm-t/i.test(targetPrinter)) ? 42 : 32;

    // Build ESC/POS binary buffer using the encoder library
    const lines = receiptData
      ? buildReceiptLines(receiptData, cols)
      : receiptTextToLines(receiptText);
    const printBuffer = buildBuffer(lines, cols);

    const tempFile = path.join(os.tmpdir(), `jomish_receipt_${Date.now()}.bin`);
    fs.writeFileSync(tempFile, printBuffer);

    if (platform === "win32" && (!targetPrinter || targetPrinter === "LPT1")) {
      try {
        const { execSync } = require("child_process");
        const defPrn = execSync(
          'powershell -NoProfile -Command "(Get-CimInstance Win32_Printer | Where-Object { $_.Default -eq $true } | Select-Object -ExpandProperty Name)"',
          { timeout: 4000 }
        ).toString().trim();
        if (defPrn) targetPrinter = defPrn;
      } catch (_) {}
    }

    let printCmd;
    if (platform === "win32") {
      if (targetPrinter && targetPrinter !== "LPT1") {
        const scriptPath = path.join(APP_BASE_DIR, "scripts", "raw_print.ps1");
        const safePrinter = targetPrinter.replace(/["`$]/g, "");
        printCmd = `powershell -ExecutionPolicy Bypass -File "${scriptPath}" "${tempFile}" "${safePrinter}"`;
      } else {
        try { fs.unlinkSync(tempFile); } catch (e) {}
        return res.json({
          success: true,
          printed: false,
          message: "No local hardware printer attached to server",
        });
      }
    } else {
      const parallelPrinter = "/dev/lp0";
      const usbPrinter = "/dev/usb/lp0";
      const parallelExists = (() => {
        try {
          fs.accessSync(parallelPrinter, fs.constants.W_OK);
          return true;
        } catch (e) {
          return false;
        }
      })();
      const usbExists = (() => {
        try {
          fs.accessSync(usbPrinter, fs.constants.W_OK);
          return true;
        } catch (e) {
          return false;
        }
      })();

      if (parallelExists) {
        printCmd = `cat "${tempFile}" > ${parallelPrinter}`;
      } else if (usbExists) {
        printCmd = `cat "${tempFile}" > ${usbPrinter}`;
      } else {
        const base64Data = printBuffer.toString("base64");
        try {
          fs.unlinkSync(tempFile);
        } catch (e) {}
        return res.json({
          success: true,
          printed: false,
          message: "Receipt generated (no hardware printer attached directly to cloud server)",
          rawEscPos: base64Data,
        });
      }
    }

    exec(
      printCmd,
      { timeout: 10000, shell: platform === "win32" ? undefined : "/bin/sh" },
      (err) => {
        try {
          fs.unlinkSync(tempFile);
        } catch (e) {}
        if (err) {
          console.warn("[PRINT SPOOLER ERROR]", err.message);
          return res.json({
            success: false,
            printed: false,
            error: "Local spooler error: " + err.message
          });
        }
        res.json({ success: true, printed: true, message: "Printed successfully" });
      },
    );
  } catch (err) {
    console.error("[PRINT ERROR] Exception:", err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── TCP Network Print: send ESC/POS directly to printer IP:port via TCP socket ──
// Inspired by the Syntax "Receipt Printer with JavaScript" video.
// Network-enabled thermal printers listen on port 9100 by default.
app.post("/api/system/print-network", authenticateToken, async (req, res) => {
  const { receiptText, receiptData, printerIp, printerPort = 9100 } = req.body;
  if (!printerIp)
    return res.status(400).json({ error: "printerIp is required" });
  if (!receiptText && !receiptData)
    return res.status(400).json({ error: "No receipt data provided" });

  try {
    const lines = receiptData
      ? buildReceiptLines(receiptData)
      : receiptTextToLines(receiptText);
    const buffer = buildBuffer(lines);

    console.log(
      `[PRINT] Sending ${buffer.length} bytes to ${printerIp}:${printerPort} via TCP`,
    );
    await printViaNetwork(buffer, printerIp, Number(printerPort));
    res.json({
      success: true,
      message: `Sent to printer at ${printerIp}:${printerPort}`,
    });
  } catch (err) {
    console.error("[PRINT NETWORK ERROR]", err.message);
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/system/reset", authenticateToken, async (req, res) => {
  if (req.user.name !== "System Technician") {
    return res.status(403).json({
      error: "Access Denied: Only the System Technician can perform a system reset.",
    });
  }

  try {
    const [ceoHash, hrHash] = await Promise.all([
      bcrypt.hash("ceo123", 10),
      bcrypt.hash("admin123", 10),
    ]);

    const tablesToClear = [
      "order_items", "pos_orders", "transactions", "sold_barcodes",
      "attendance_logs", "schedules", "employee_notes", "internal_messages",
      "email_messages", "notices", "calendar_events", "shifts", "devices",
      "products", "employees", "credit_records", "expense_categories",
    ];

    await db.withTransaction(async (q) => {
      for (const table of tablesToClear) {
        await q(`DELETE FROM ${table}`);
      }

      // Insert default CEO
      await q(
        "INSERT INTO employees (first_name, last_name, email, username, password, role, department, salary) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        ["Default", "CEO", "ceo@jomish.com", "ceo", ceoHash, "CEO", "Executive", 0]
      );

      // Insert default HR
      await q(
        "INSERT INTO employees (first_name, last_name, email, username, password, role, department, salary) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        ["Master", "HR", "admin@jomish.com", "admin", hrHash, "HR", "Administration", 0]
      );
    });

    emitAndBust("employees", "employees");
    emitAndBust("transactions", "finance_summary");
    emitAndBust("products", "products");
    emitAndBust("attendance", "attendance");
    io.emit("db_updated", { module: "schedules" });
    io.emit("db_updated", { module: "messages" });
    io.emit("db_updated", { module: "calendar" });

    res.json({
      success: true,
      message: "Database successfully cleared. Seed accounts created: CEO (ceo / ceo123) and HR (admin / admin123).",
    });
  } catch (err) {
    console.error("[RESET] System reset failed:", err);
    res.status(500).json({ error: "Reset failed: " + err.message });
  }
});

// BACKUP: Stream the SQLite .db file to the client
app.get("/api/system/backup", authenticateToken, (req, res) => {
  if (req.user.name !== "System Technician") {
    return res
      .status(403)
      .json({
        error:
          "Access Denied: Only the System Technician can perform a backup.",
      });
  }

  const dbModule = require("./database");
  const dbFilePath = dbModule.dbPath;

  if (!dbFilePath) {
    return res
      .status(400)
      .json({ error: "Backup is only supported with SQLite databases." });
  }

  // Flush WAL to main DB file before downloading
  db.run("PRAGMA wal_checkpoint(TRUNCATE)", (err) => {
    if (err) {
      console.error("[BACKUP] WAL checkpoint error:", err.message);
      // Non-fatal: proceed anyway
    }
    if (!fs.existsSync(dbFilePath)) {
      return res
        .status(404)
        .json({ error: "Database file not found on server." });
    }

    const stat = fs.statSync(dbFilePath);
    const dateStr = new Date().toISOString().split("T")[0];
    const filename = `jomish_backup_${dateStr}.sqlite`;

    res.setHeader("Content-Type", "application/octet-stream");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.setHeader("Content-Length", stat.size);

    const fileStream = fs.createReadStream(dbFilePath);
    fileStream.pipe(res);
  });
});

// RESTORE: Receive an uploaded .db file, replace the current database, then restart
app.post("/api/system/restore", authenticateToken, (req, res) => {
  if (req.user.name !== "System Technician") {
    return res
      .status(403)
      .json({
        error:
          "Access Denied: Only the System Technician can perform a restore.",
      });
  }

  const dbModule = require("./database");
  const dbFilePath = dbModule.dbPath;

  if (!dbFilePath) {
    return res
      .status(400)
      .json({ error: "Restore is only supported with SQLite databases." });
  }

  const chunks = [];
  req.on("data", (chunk) => chunks.push(chunk));
  req.on("end", () => {
    const buffer = Buffer.concat(chunks);

    if (buffer.length < 100) {
      return res
        .status(400)
        .json({ error: "Uploaded file appears to be empty or corrupt." });
    }

    // Validate SQLite magic header: "SQLite format 3\0"
    const magic = buffer.slice(0, 16).toString("utf8");
    if (!magic.startsWith("SQLite format 3")) {
      return res
        .status(400)
        .json({ error: "Invalid file: Not a valid SQLite database." });
    }

    try {
      // Write to a staging file to avoid Windows file lock errors
      const restorePath = dbFilePath + ".restore";
      fs.writeFileSync(restorePath, buffer);

      console.log(
        `[RESTORE] Backup staged to ${restorePath} by ${req.user.name}. Restarting server to apply...`,
      );
      res.json({
        success: true,
        message: "Database restored successfully. Server is restarting.",
      });

      // Graceful exit â€” the .bat launcher should restart the process
      // The startup script in database.js will apply the .restore file
      setTimeout(() => process.exit(0), 1000);
    } catch (e) {
      console.error("[RESTORE] Error writing staging restore file:", e.message);
      res
        .status(500)
        .json({ error: "Failed to write restored database: " + e.message });
    }
  });

  req.on("error", (e) => {
    res.status(500).json({ error: "Upload stream error: " + e.message });
  });
});

// UPDATE: Receive an uploaded .zip file, extract it, apply over files, then restart
app.post("/api/system/update", authenticateToken, (req, res) => {
  if (req.user.name !== "System Technician") {
    return res
      .status(403)
      .json({
        error:
          "Access Denied: Only the System Technician can perform an update.",
      });
  }

  const updateDir = path.join(APP_BASE_DIR, "updates");
  const stagingDir = path.join(updateDir, "staging");
  const zipPath = path.join(updateDir, "update_temp.zip");
  const batPath = path.join(updateDir, "apply_update.bat");

  if (!fs.existsSync(updateDir)) fs.mkdirSync(updateDir);

  const chunks = [];
  req.on("data", (chunk) => chunks.push(chunk));
  req.on("end", () => {
    const buffer = Buffer.concat(chunks);

    if (buffer.length < 100) {
      return res
        .status(400)
        .json({ error: "Uploaded file appears to be empty or corrupt." });
    }

    try {
      fs.writeFileSync(zipPath, buffer);

      // Clean staging dir if exists
      if (fs.existsSync(stagingDir)) {
        fs.rmSync(stagingDir, { recursive: true, force: true });
      }


      // Extract using PowerShell
      exec(
        `powershell -Command "Expand-Archive -Path '${zipPath}' -DestinationPath '${stagingDir}' -Force"`,
        (err) => {
          if (err) {
            console.error("[UPDATE] Extraction failed:", err);
            return res
              .status(500)
              .json({ error: "Extraction failed: " + err.message });
          }

          // Protect sensitive data from being accidentally overwritten
          const configPath = path.join(stagingDir, "config");
          const dataPath = path.join(stagingDir, "data");
          const rootDbPath = path.join(stagingDir, "jomish.db");
          if (fs.existsSync(configPath))
            fs.rmSync(configPath, { recursive: true, force: true });
          if (fs.existsSync(dataPath))
            fs.rmSync(dataPath, { recursive: true, force: true });
          if (fs.existsSync(rootDbPath)) fs.unlinkSync(rootDbPath);

          // Create the batch script
          const batContent = `
@echo off
echo [Jomish Updater] Waiting 3 seconds for server to shut down...
timeout /t 3 /nobreak >nul
echo [Jomish Updater] Copying update files...
xcopy /Y /E "${stagingDir}\\*" "${APP_BASE_DIR}"
echo [Jomish Updater] Cleaning up staging directory...
rmdir /S /Q "${stagingDir}"
del /Q "${zipPath}"
echo [Jomish Updater] Restarting server...
cd "${APP_BASE_DIR}"
start "" wscript.exe Start_Jomish_Suite.vbs
del "%~f0"
`;
          fs.writeFileSync(batPath, batContent.trim());

          console.log(
            `[UPDATE] Update staged successfully by ${req.user.name}. Restarting server to apply...`,
          );
          res.json({
            success: true,
            message: "Update staged successfully. Server is restarting.",
          });

          // Spawn the batch script detached and exit
          const child = spawn("cmd.exe", ["/c", batPath], {
            detached: true,
            stdio: "ignore",
            cwd: APP_BASE_DIR,
          });
          child.unref();

          setTimeout(() => process.exit(0), 1000);
        },
      );
    } catch (e) {
      console.error("[UPDATE] Error processing update:", e.message);
      res.status(500).json({ error: "Failed to process update: " + e.message });
    }
  });

  req.on("error", (e) => {
    res.status(500).json({ error: "Upload stream error: " + e.message });
  });
});

// 5. POS (Point of Sale)
app.get("/api/products", authenticateToken, (req, res) => {
  let userPrefix = (req.user && req.user.prefix) ? String(req.user.prefix).toLowerCase().trim() : "";
  if (!userPrefix && req.user && req.user.username) {
    const uMatch = String(req.user.username).trim().match(/^([A-Za-z]{2,8})\d+$/);
    if (uMatch) userPrefix = uMatch[1].toLowerCase();
  }
  let schema = getSchema();
  if (req.user && req.user.role !== "TECH" && userPrefix && userPrefix !== "public") {
    schema = userPrefix === "demo" ? "demo" : "t_" + userPrefix;
  }

  asyncLocalStorage.run(schema, () => {
    const isForceRefresh = req.query.force_refresh === "true" || !!req.query._t;
    if (!isForceRefresh) {
      const cached = getCache(schema, "products");
      if (cached) return res.json(cached);
    }
    // Return photo_base64 if it's a URL or short string; omit legacy large base64 payloads to keep listing fast
    const prodListSql = `
      SELECT id, name, category, price, stock, barcode, barcode_end, buying_price, track_stock, low_stock_threshold,
        CASE 
          WHEN photo_base64 LIKE '/%' OR photo_base64 LIKE 'http%' THEN photo_base64 
          WHEN photo_base64 IS NOT NULL AND LENGTH(photo_base64) <= 500 THEN photo_base64 
          ELSE NULL 
        END AS photo_base64,
        CASE WHEN photo_base64 IS NOT NULL AND LENGTH(photo_base64) > 0 THEN 1 ELSE 0 END AS has_photo 
      FROM products
    `;
    db.all(prodListSql, [], (err, products) => {
      if (err) return res.status(500).json({ error: err.message });
      db.all(
        "SELECT product_id, barcode FROM product_barcodes",
        [],
        (err, barcodes) => {
          const barcodeMap = {};
          if (!err && barcodes) {
            barcodes.forEach((b) => {
              if (!barcodeMap[b.product_id]) barcodeMap[b.product_id] = [];
              barcodeMap[b.product_id].push(b.barcode);
            });
          }

          const todayDateStr = getUgandaTodayDateString();
          const todayStartIso = new Date(todayDateStr + "T00:00:00+03:00").toISOString();
          const todayStartSql = todayStartIso.replace("T", " ").replace(/\.\d+Z$/, "");

          const salesSql = `
            SELECT 
              oi.product_id, 
              oi.product_name, 
              COALESCE(SUM(oi.qty), 0) AS total_sold,
              COALESCE(SUM(CASE WHEN po.order_date >= ? THEN oi.qty ELSE 0 END), 0) AS sold_today
            FROM order_items oi
            JOIN pos_orders po ON oi.pos_order_id = po.id
            LEFT JOIN transactions t ON po.transaction_id = t.id
            WHERE (t.payment_status IS NULL OR t.payment_status != 'PENDING')
            GROUP BY oi.product_id, oi.product_name
          `;

          db.all(salesSql, [todayStartSql], (salesErr, salesRows) => {
            const norm = (s) => String(s || "").toLowerCase().replace(/\s+/g, " ").trim();
            const prodById = new Map();
            const prodByName = new Map();
            const prodSales = new Map();

            products.forEach((p) => {
              prodById.set(Number(p.id), p);
              const n = norm(p.name);
              if (n && !prodByName.has(n)) prodByName.set(n, p);
              prodSales.set(p.id, { total_sold: 0, sold_today: 0 });
            });

            if (!salesErr && salesRows) {
              salesRows.forEach((r) => {
                const qty = Number(r.total_sold) || 0;
                const todayQty = Number(r.sold_today) || 0;
                const pid = Number(r.product_id);
                const pNameNorm = norm(r.product_name);
                const matchedProd = (pid && prodById.get(pid)) || (pNameNorm && prodByName.get(pNameNorm));
                if (matchedProd) {
                  const s = prodSales.get(matchedProd.id);
                  s.total_sold += qty;
                  s.sold_today += todayQty;
                }
              });
            }

            const productsWithDetails = products.map((p) => {
              const s = prodSales.get(p.id) || { total_sold: 0, sold_today: 0 };
              return {
                ...p,
                additional_barcodes: barcodeMap[p.id] || [],
                total_sold: s.total_sold,
                sold_today: s.sold_today,
              };
            });

            const result = { products: productsWithDetails };
            setCache(schema, "products", result, 15); // 15s TTL
            res.json(result);
          });
        },
      );
    });
  });
});

// Dedicated product sales analytics / counter report for CEO and Management
app.get("/api/reports/products-sold", authenticateToken, (req, res) => {
  let userPrefix = (req.user && req.user.prefix) ? String(req.user.prefix).toLowerCase().trim() : "";
  if (!userPrefix && req.user && req.user.username) {
    const uMatch = String(req.user.username).trim().match(/^([A-Za-z]{2,8})\d+$/);
    if (uMatch) userPrefix = uMatch[1].toLowerCase();
  }
  let schema = getSchema();
  if (req.user && req.user.role !== "TECH" && userPrefix && userPrefix !== "public") {
    schema = userPrefix === "demo" ? "demo" : "t_" + userPrefix;
  }

  asyncLocalStorage.run(schema, () => {
    const { start_date, end_date, shift_start, shift_end } = req.query;
    const todayDateStr = getUgandaTodayDateString();
  const todayStartIso = new Date(todayDateStr + "T00:00:00+03:00").toISOString();
  const todayStartSql = todayStartIso.replace("T", " ").replace(/\.\d+Z$/, "");

  // Build main date filter (applies to total_sold scope as well when date range selected)
  let dateFilter = "";
  let params = [];
  if (shift_start) {
    // Per-shift mode: restrict the entire query to the shift window
    dateFilter = shift_end
      ? "AND po.order_date >= ? AND po.order_date <= ?"
      : "AND po.order_date >= ?";
    params = shift_end ? [shift_start, shift_end] : [shift_start];
  } else if (start_date && end_date) {
    const { startIso, endIso } = getUgandaDateRangeIso(start_date, end_date);
    dateFilter = "AND po.order_date >= ? AND po.order_date <= ?";
    params = [startIso, endIso];
  }

  // The "sold_today" column uses the period start (shift start or today start)
  const periodStart = shift_start || todayStartSql;

  // 1. Fetch current catalog products
  db.all(
    "SELECT id, name, category, price, buying_price, stock, track_stock, low_stock_threshold FROM products ORDER BY name ASC",
    [],
    (pErr, products) => {
      if (pErr) return res.status(500).json({ error: pErr.message });

      // 2. Fetch aggregated sales from order_items joined with pos_orders
      const salesSql = `
        SELECT 
          oi.product_id, 
          oi.product_name, 
          COALESCE(SUM(oi.qty), 0) AS total_sold,
          COALESCE(SUM(CASE WHEN po.order_date >= ? THEN oi.qty ELSE 0 END), 0) AS sold_today,
          COALESCE(SUM(oi.total), 0) AS total_revenue
        FROM order_items oi
        JOIN pos_orders po ON oi.pos_order_id = po.id ${dateFilter}
        LEFT JOIN transactions t ON po.transaction_id = t.id
        WHERE (t.payment_status IS NULL OR t.payment_status != 'PENDING')
        GROUP BY oi.product_id, oi.product_name
      `;

      db.all(salesSql, [periodStart, ...params], (salesErr, salesRows) => {
        if (salesErr) return res.status(500).json({ error: salesErr.message });

        const norm = (s) => String(s || "").toLowerCase().replace(/\s+/g, " ").trim();
        const prodById = new Map();
        const prodByName = new Map();
        const prodSales = new Map();

        (products || []).forEach((p) => {
          prodById.set(Number(p.id), p);
          const n = norm(p.name);
          if (n && !prodByName.has(n)) prodByName.set(n, p);
          prodSales.set(p.id, {
            id: p.id,
            name: p.name,
            category: p.category || "General",
            price: Number(p.price) || 0,
            buying_price: Number(p.buying_price) || 0,
            stock: Number(p.stock) || 0,
            track_stock: p.track_stock,
            low_stock_threshold: p.low_stock_threshold || 10,
            total_sold: 0,
            sold_today: 0,
            total_revenue: 0,
          });
        });

        const unlinkedMap = new Map();

        (salesRows || []).forEach((r) => {
          const qty = Number(r.total_sold) || 0;
          const todayQty = Number(r.sold_today) || 0;
          const rev = Number(r.total_revenue) || 0;
          const pid = Number(r.product_id);
          const pNameNorm = norm(r.product_name);

          // Priority 1: Match by Product ID
          // Priority 2: Match by Normalized Name (handles case & multi-space variations)
          const matchedProd = (pid && prodById.get(pid)) || (pNameNorm && prodByName.get(pNameNorm));

          if (matchedProd) {
            const entry = prodSales.get(matchedProd.id);
            entry.total_sold += qty;
            entry.sold_today += todayQty;
            entry.total_revenue += rev;
          } else {
            // Uncataloged or deleted product sales: keep track so totals are 100% accurate
            const key = pNameNorm || `archived_${pid || 'item'}`;
            if (!unlinkedMap.has(key)) {
              unlinkedMap.set(key, {
                id: pid || 0,
                name: r.product_name || "Uncataloged Item",
                category: "Archived / Custom",
                price: qty > 0 ? Math.round(rev / qty) : 0,
                buying_price: 0,
                stock: 0,
                track_stock: 0,
                low_stock_threshold: 0,
                total_sold: 0,
                sold_today: 0,
                total_revenue: 0,
                is_archived: true,
              });
            }
            const unEntry = unlinkedMap.get(key);
            unEntry.total_sold += qty;
            unEntry.sold_today += todayQty;
            unEntry.total_revenue += rev;
          }
        });

        const allItems = [...prodSales.values(), ...unlinkedMap.values()];
        allItems.sort((a, b) => b.total_sold - a.total_sold || (a.name || "").localeCompare(b.name || ""));

        let totalItemsSold = 0;
        let totalItemsSoldToday = 0;
        let totalRevenue = 0;

        allItems.forEach((item) => {
          totalItemsSold += item.total_sold;
          totalItemsSoldToday += item.sold_today;
          totalRevenue += item.total_revenue;
        });

        res.json({
          products: allItems,
          totalItemsSold,
          totalItemsSoldToday,
          totalRevenue,
        });
      });
    }
  );
  });
});


app.get("/api/barcodes/sold", authenticateToken, (req, res) => {
  db.all("SELECT barcode FROM sold_barcodes", [], (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    res.json({ sold_barcodes: rows.map((r) => r.barcode) });
  });
});

app.post("/api/products", authenticateToken, (req, res) => {
  const { name, category, price, photo_base64, buying_price, track_stock, low_stock_threshold, stock: reqStock, barcode } = req.body;
  const ts = track_stock === undefined ? 1 : (parseInt(track_stock) === 0 ? 0 : 1);
  const stock = ts === 0 ? 0 : (parseInt(reqStock) || 0);
  const bp = parseFloat(buying_price) || 0;
  const lst = low_stock_threshold !== undefined && low_stock_threshold !== null ? parseInt(low_stock_threshold) : 10;
  const prodBarcode = barcode && String(barcode).trim() ? String(barcode).trim() : null;

  db.run(
    "INSERT INTO products (name, category, price, stock, barcode, barcode_end, photo_base64, buying_price, track_stock, low_stock_threshold) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)",
    [name, category, price, stock, prodBarcode, photo_base64 || null, bp, ts, lst],
    function (err) {
      if (err) {
        console.error("[PRODUCT CREATE ERROR]", err.message);
        return res.status(500).json({ error: err.message });
      }
      const newId = this.lastID;
      emitAndBust("products", "products");
      res.json({ id: newId, name, stock, track_stock: ts, auto_assigned: false });
    },
  );
});

app.post("/api/products/:id/scan-assign", authenticateToken, (req, res) => {
  const productId = req.params.id;
  const { barcode, amount } = req.body;
  const qty = parseInt(amount) || 1;

  if (!barcode) return res.status(400).json({ error: "Barcode required" });

  // Check if this barcode is already assigned to THIS product to avoid duplicate linking
  db.get(
    `SELECT id FROM product_barcodes WHERE product_id = ? AND barcode = ?`,
    [productId, barcode],
    (err, row) => {
      if (err) return res.status(500).json({ error: err.message });

      if (row) {
        // Already linked to THIS product, but we still increase the stock!
        db.run(
          `UPDATE products SET stock = stock + ? WHERE id = ?`,
          [qty, productId],
          () => {
            emitAndBust("products", "products");
            res.json({ success: true, barcode, message: "Stock increased" });
          },
        );
        return;
      }

      // Link barcode and increase stock
      db.run(
        `INSERT INTO product_barcodes (product_id, barcode, source) VALUES (?, ?, 'scanned')`,
        [productId, barcode],
        function (err) {
          if (err) return res.status(500).json({ error: err.message });
          db.run(
            `UPDATE products SET stock = stock + ? WHERE id = ?`,
            [qty, productId],
            () => {
              emitAndBust("products", "products");
              res.json({ success: true, barcode });
            },
          );
        },
      );
    },
  );
});

app.post("/api/products/:id/generate-label", authenticateToken, (req, res) => {
  const productId = req.params.id;
  // All units of the same product share ONE barcode: JOM-{productId}
  const label = `JOM-${productId}`;

  // Check if this barcode already exists for this product
  db.get(
    `SELECT id FROM product_barcodes WHERE product_id = ? AND barcode = ?`,
    [productId, label],
    (err, existing) => {
      if (err) return res.status(500).json({ error: err.message });
      if (existing) {
        // Already registered - just add stock
        db.run(
          `UPDATE products SET stock = stock + 1 WHERE id = ?`,
          [productId],
          () => {
            emitAndBust("products", "products");
            res.json({
              success: true,
              barcode: label,
              note: "Shared barcode reused",
            });
          },
        );
      } else {
        db.run(
          `INSERT INTO product_barcodes (product_id, barcode, source) VALUES (?, ?, 'generated')`,
          [productId, label],
          function (err) {
            if (err) return res.status(500).json({ error: err.message });
            db.run(
              `UPDATE products SET stock = stock + 1 WHERE id = ?`,
              [productId],
              () => {
                emitAndBust("products", "products");
                res.json({ success: true, barcode: label });
              },
            );
          },
        );
      }
    },
  );
});

app.post(
  "/api/products/:id/generate-labels-bulk",
  authenticateToken,
  (req, res) => {
    const productId = req.params.id;
    const count = parseInt(req.body.count) || 0;
    if (count <= 0)
      return res.status(400).json({ error: "Count must be positive" });

    // All units of the same product share ONE barcode: JOM-{productId}
    const sharedBarcode = `JOM-${productId}`;

    // Check if this shared barcode already exists for this product
    db.get(
      `SELECT id FROM product_barcodes WHERE product_id = ? AND barcode = ?`,
      [productId, sharedBarcode],
      (err, existing) => {
        if (err) return res.status(500).json({ error: err.message });

        if (existing) {
          // Barcode already registered â€” just increase stock
          db.run(
            `UPDATE products SET stock = stock + ? WHERE id = ?`,
            [count, productId],
            (err) => {
              if (err) return res.status(500).json({ error: err.message });
              emitAndBust("products", "products");
              res.json({
                success: true,
                count,
                labels: [sharedBarcode],
                note: "Shared barcode reused",
              });
            },
          );
        } else {
          // Register the shared barcode once, then increase stock
          db.run(
            `INSERT INTO product_barcodes (product_id, barcode, source) VALUES (?, ?, 'generated')`,
            [productId, sharedBarcode],
            (err) => {
              if (err) return res.status(500).json({ error: err.message });
              db.run(
                `UPDATE products SET stock = stock + ? WHERE id = ?`,
                [count, productId],
                (err) => {
                  if (err) return res.status(500).json({ error: err.message });
                  emitAndBust("products", "products");
                  res.json({ success: true, count, labels: [sharedBarcode] });
                },
              );
            },
          );
        }
      },
    );
  },
);

app.patch("/api/products/:id/stock", authenticateToken, (req, res) => {
  const { increment } = req.body;
  const productId = req.params.id;
  const inc = parseInt(increment) || 0;
  if (inc <= 0)
    return res.status(400).json({ error: "Increment must be positive" });

  const performedBy = req.user ? (req.user.name || req.user.username || "Admin") : "Admin";

  db.get("SELECT * FROM products WHERE id = ?", [productId], (err, product) => {
    if (err) return res.status(500).json({ error: err.message });
    if (!product) return res.status(404).json({ error: "Product not found" });

    // Extend barcode range for restocked units
    const oldEnd =
      parseInt(product.barcode_end) || parseInt(product.barcode) || 0;
    const newLabelStart = oldEnd + 1;
    const newLabelEnd = oldEnd + inc;

    db.run(
      "UPDATE products SET stock = stock + ?, barcode_end = ? WHERE id = ?",
      [inc, newLabelEnd.toString(), productId],
      function (e) {
        if (e) return res.status(500).json({ error: e.message });
        // Log stock movement
        db.run(
          `INSERT INTO stock_movements (product_id, product_name, movement_type, qty, stock_before, stock_after, note, performed_by) VALUES (?, ?, 'RESTOCK', ?, ?, ?, ?, ?)`,
          [productId, product.name, inc, product.stock, product.stock + inc, 'Manual restock', performedBy],
          (smErr) => { if (smErr) console.error('[stock_movements] RESTOCK insert error:', smErr.message); }
        );
        emitAndBust("products", "products");
        res.json({
          message: `Stock updated +${inc}`,
          product_name: product.name,
          new_labels: { start: newLabelStart, end: newLabelEnd, count: inc },
          product: {
            ...product,
            stock: product.stock + inc,
            barcode_end: newLabelEnd.toString(),
          },
        });
      },
    );
  });
});

app.delete("/api/petty-cash/:id", authenticateToken, (req, res) => {
  db.run(
    `DELETE FROM petty_cash WHERE id = ?`,
    [req.params.id],
    function (err) {
      if (err) return res.status(500).json({ error: err.message });
      io.emit("db_updated", { module: "petty_cash" });
      res.json({ success: true });
    },
  );
});

app.delete("/api/products/:id", authenticateToken, (req, res) => {
  const pid = req.params.id;
  // Also remove any barcodes registered for this product
  db.run("DELETE FROM product_barcodes WHERE product_id = ?", [pid], () => {
    db.run("DELETE FROM products WHERE id = ?", [pid], function (err) {
      if (err) return res.status(500).json({ error: err.message });
      emitAndBust("products", "products");
      res.json({ message: "Product deleted" });
    });
  });
});

app.put("/api/products/:id", authenticateToken, (req, res) => {
  let {
    name,
    category,
    price,
    barcode,
    barcode_end,
    photo_base64,
    buying_price,
    track_stock,
    low_stock_threshold,
    stock: reqStock,
  } = req.body;
  const { id } = req.params;

  db.get("SELECT barcode, barcode_end, stock FROM products WHERE id = ?", [id], (err, current) => {
    if (err) return res.status(500).json({ error: err.message });

    let finalBarcode = barcode ? barcode.toString().trim() : (current?.barcode || `JOM-${id}`);
    let finalBarcodeEnd = barcode_end !== undefined ? (barcode_end ? barcode_end.toString().trim() : null) : (current?.barcode_end || null);

    const bp = parseFloat(buying_price) || 0;
    const ts = track_stock === undefined ? 1 : (parseInt(track_stock) === 0 ? 0 : 1);
    const lst = low_stock_threshold !== undefined && low_stock_threshold !== null ? parseInt(low_stock_threshold) : 10;
    const finalStock = ts === 0 ? 0 : (reqStock !== undefined ? parseInt(reqStock) || 0 : (current?.stock || 0));

    const params = [name, category, price, finalStock, finalBarcode, finalBarcodeEnd, bp, ts, lst, id];
    let sql =
      "UPDATE products SET name = ?, category = ?, price = ?, stock = ?, barcode = ?, barcode_end = ?, buying_price = ?, track_stock = ?, low_stock_threshold = ? WHERE id = ?";

    if (photo_base64 !== undefined) {
      sql =
        "UPDATE products SET name = ?, category = ?, price = ?, stock = ?, barcode = ?, barcode_end = ?, buying_price = ?, track_stock = ?, low_stock_threshold = ?, photo_base64 = ? WHERE id = ?";
      params.splice(9, 0, photo_base64 && photo_base64.trim() ? photo_base64.trim() : null); // insert photo before id
    }

    db.run(sql, params, function (err) {
      if (err) {
        return res.status(500).json({ error: err.message });
      }
      emitAndBust("products", "products");
      res.json({ message: "Product updated successfully" });
    });
  });
});

app.patch("/api/products/:id/photo", authenticateToken, (req, res) => {
  const { photo_base64 } = req.body;
  console.log(
    `[PRODUCT PHOTO UPDATE] ID: ${req.params.id}, Has Photo: ${photo_base64 ? "YES (" + photo_base64.length + " chars)" : "NO"}`,
  );
  db.run(
    "UPDATE products SET photo_base64 = ? WHERE id = ?",
    [photo_base64, req.params.id],
    function (err) {
      if (err) return res.status(500).json({ error: err.message });
      emitAndBust("products", "products");
      res.json({ message: "Photo updated" });
    },
  );
});

// Upload product photo — accepts base64 image data directly from system
// Saves locally to public/uploads/products/<tenantPrefix>_<timestamp>_<random>.<ext>
// Or forwards to Cloudinary if configured in config.json / environment variables
app.post("/api/upload/product-photo", authenticateToken, async (req, res) => {
  try {
    const { image, filename } = req.body;
    if (!image) {
      return res.status(400).json({ error: "No image data provided" });
    }

    const schema = req.tenantSchema || getSchema();
    const prefix = schema.startsWith("t_") ? schema.slice(2) : "public";

    // 1. Check if Cloudinary is configured (via individual keys, config.json, or CLOUDINARY_URL)
    let cConfig = null;
    const rawUrl = process.env.CLOUDINARY_URL || (config.cloudinary && config.cloudinary.url);
    if (rawUrl && rawUrl.startsWith("cloudinary://")) {
      try {
        const u = new URL(rawUrl);
        cConfig = {
          cloud_name: u.hostname,
          api_key: u.username,
          api_secret: u.password
        };
      } catch (_) {}
    }
    if (!cConfig) {
      const c = config.cloudinary || {};
      const cloud_name = (process.env.CLOUDINARY_CLOUD_NAME || c.cloud_name || "").trim();
      const api_key = (process.env.CLOUDINARY_API_KEY || c.api_key || "").trim();
      const api_secret = (process.env.CLOUDINARY_API_SECRET || c.api_secret || "").trim();
      if (cloud_name && api_key && api_secret) {
        cConfig = { cloud_name, api_key, api_secret };
      }
    }

    if (cConfig && cConfig.cloud_name && cConfig.api_key && cConfig.api_secret) {
      try {
        const timestamp = Math.round(Date.now() / 1000);
        const publicId = `${prefix}_prod_${Date.now()}`;
        const crypto = require("crypto");
        const stringToSign = `public_id=${publicId}&timestamp=${timestamp}${cConfig.api_secret}`;
        const signature = crypto.createHash("sha1").update(stringToSign).digest("hex");

        const formData = new URLSearchParams();
        formData.append("file", image);
        formData.append("api_key", cConfig.api_key);
        formData.append("timestamp", String(timestamp));
        formData.append("public_id", publicId);
        formData.append("signature", signature);

        const cRes = await fetch(`https://api.cloudinary.com/v1_1/${cConfig.cloud_name}/image/upload`, {
          method: "POST",
          body: formData
        });

        if (cRes.ok) {
          const cData = await cRes.json();
          let cUrl = cData.secure_url || cData.url;
          // Auto-optimize delivery: WebP/AVIF format + auto quality + responsive limit
          if (cUrl && cUrl.includes("/image/upload/")) {
            cUrl = cUrl.replace("/image/upload/", "/image/upload/f_auto,q_auto,w_800,c_limit/");
          }
          return res.json({
            url: cUrl,
            storage: "cloudinary",
            message: "Photo uploaded to Cloudinary successfully"
          });
        } else {
          const cErr = await cRes.text();
          console.warn("[Cloudinary] Upload failed, falling back to local storage:", cErr);
        }
      } catch (cEx) {
        console.warn("[Cloudinary] Connection error, falling back to local storage:", cEx.message);
      }
    }

    // 2. Default: Fast local zero-config storage
    const uploadsDir = path.join(APP_BASE_DIR, "public", "uploads", "products");
    if (!fs.existsSync(uploadsDir)) {
      fs.mkdirSync(uploadsDir, { recursive: true });
    }

    const matches = image.match(/^data:image\/([a-zA-Z0-9+]+);base64,(.+)$/);
    let ext = "jpg";
    let buffer;
    if (matches) {
      ext = matches[1].replace("+xml", "") || "jpg";
      if (ext === "jpeg") ext = "jpg";
      buffer = Buffer.from(matches[2], "base64");
    } else {
      buffer = Buffer.from(image, "base64");
    }

    if (buffer.length > 10 * 1024 * 1024) {
      return res.status(400).json({ error: "Image file exceeds 10MB limit" });
    }

    const safePrefix = prefix.replace(/[^a-zA-Z0-9_-]/g, "");
    const safeName = `${safePrefix}_${Date.now()}_${Math.random().toString(36).substring(2, 8)}.${ext}`;
    const filePath = path.join(uploadsDir, safeName);

    await fs.promises.writeFile(filePath, buffer);
    const publicUrl = `/uploads/products/${safeName}`;

    res.json({
      url: publicUrl,
      storage: "local",
      size: buffer.length,
      message: "Photo uploaded successfully"
    });
  } catch (err) {
    console.error("[Product Photo Upload Error]:", err);
    res.status(500).json({ error: "Failed to upload photo: " + err.message });
  }
});

// Get single product photo (so POS can load it on demand)
app.get("/api/products/:id/photo", authenticateToken, (req, res) => {
  db.get("SELECT id, photo_base64 FROM products WHERE id = ?", [req.params.id], (err, row) => {
    if (err) return res.status(500).json({ error: err.message });
    if (!row) return res.status(404).json({ error: "Not found" });
    res.json({ id: row.id, photo_base64: row.photo_base64 || null });
  });
});

// Get stock movements for a product — merges stock_movements + order_items for full history
app.get("/api/products/:id/movements", authenticateToken, async (req, res) => {
  const productId = req.params.id;
  const limit = parseInt(req.query.limit) || 300;

  try {
    // 1. Fetch all explicit stock_movements rows
    const smRows = await new Promise((resolve) => {
      db.all(
        `SELECT id, product_id, product_name, movement_type, qty, stock_before, stock_after, note, performed_by, created_at
         FROM stock_movements WHERE product_id = ? ORDER BY created_at DESC`,
        [productId],
        (err, rows) => {
          if (err) {
            console.warn('[movements GET] stock_movements query error:', err.message);
            resolve([]);
          } else {
            resolve(rows || []);
          }
        }
      );
    });

    // Build set of pos_order_ids already captured via "Sale #<id>" note
    const capturedOrderIds = new Set();
    smRows.forEach(r => {
      if (r.note) {
        const m = r.note.match(/Sale #(\d+)/i);
        if (m) capturedOrderIds.add(parseInt(m[1]));
      }
    });

    // 2. Fetch all sales from order_items not already in stock_movements
    const salesRows = await new Promise((resolve) => {
      db.all(
        `SELECT oi.pos_order_id, oi.product_id, oi.product_name, oi.qty,
                po.order_date as created_at, po.served_by, po.invoice_number
         FROM order_items oi
         LEFT JOIN pos_orders po ON po.id = oi.pos_order_id
         WHERE oi.product_id = ?
         ORDER BY po.order_date DESC`,
        [productId],
        (err, rows) => {
          if (err) {
            console.warn('[movements GET] salesRows query error:', err.message);
            resolve([]);
          } else {
            resolve(rows || []);
          }
        }
      );
    });

    // Convert to movement-shaped objects, skip already captured ones
    const syntheticSales = salesRows
      .filter(r => !capturedOrderIds.has(r.pos_order_id))
      .map(r => ({
        id: `oi_${r.pos_order_id}`,
        product_id: r.product_id,
        product_name: r.product_name,
        movement_type: 'SALE',
        qty: -Math.abs(r.qty || 1),
        stock_before: null,
        stock_after: null,
        note: `Sale #${r.pos_order_id}${r.invoice_number ? ' (Inv: ' + r.invoice_number + ')' : ''}`,
        performed_by: r.served_by || 'Cashier',
        created_at: r.created_at || new Date().toISOString()
      }));

    // 3. Merge, sort newest-first, apply limit
    const all = [...smRows, ...syntheticSales]
      .sort((a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0))
      .slice(0, limit);

    res.json({ movements: all });
  } catch (err) {
    console.error('[movements GET] error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Add manual stock movement (adjustment)
app.post("/api/products/:id/movements", authenticateToken, (req, res) => {
  const productId = req.params.id;
  const { qty, note, movement_type } = req.body;
  const qtyInt = parseInt(qty);
  if (!qtyInt) return res.status(400).json({ error: "Invalid quantity" });
  const performedBy = req.user ? (req.user.name || req.user.username || "Admin") : "Admin";
  const mType = movement_type || (qtyInt > 0 ? 'RESTOCK' : 'ADJUSTMENT');

  db.get("SELECT id, name, stock FROM products WHERE id = ?", [productId], (err, product) => {
    if (err) return res.status(500).json({ error: err.message });
    if (!product) return res.status(404).json({ error: "Product not found" });
    const newStock = product.stock + qtyInt;
    db.run("UPDATE products SET stock = ? WHERE id = ?", [newStock < 0 ? 0 : newStock, productId], (e) => {
      if (e) return res.status(500).json({ error: e.message });
      db.run(
        `INSERT INTO stock_movements (product_id, product_name, movement_type, qty, stock_before, stock_after, note, performed_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [productId, product.name, mType, qtyInt, product.stock, newStock < 0 ? 0 : newStock, note || '', performedBy],
        (smErr) => { if (smErr) console.error('[stock_movements] Manual adjust insert error:', smErr.message); }
      );
      emitAndBust("products", "products");
      res.json({ success: true, new_stock: newStock < 0 ? 0 : newStock });
    });
  });
});

// In-memory idempotency cache for fast-path checkout deduplication
const recentCheckouts = new Map(); // client_uuid -> { result, timestamp }
function rememberCheckout(uuid, result) {
  if (!uuid) return;
  if (recentCheckouts.size > 5000) {
    const firstKey = recentCheckouts.keys().next().value;
    if (firstKey) recentCheckouts.delete(firstKey);
  }
  recentCheckouts.set(uuid, { result, timestamp: Date.now() });
}
setInterval(() => {
  const cutoff = Date.now() - 300000; // 5 min TTL
  for (const [k, v] of recentCheckouts.entries()) {
    if (v.timestamp < cutoff) recentCheckouts.delete(k);
  }
}, 60000);

// ── RECEIPT NUMBER RECYCLING AT RCPT 4000 ────────────────────────────────────
// When receipt_no hits 4000, preserves all orders/transactions from the current/latest shift
// (and any pending/unpaid invoices/COD or active credit debts), purges older closed orders,
// and recycles receipt_no_seq to start back at 1 (0001).
const RCPT_RECYCLE_THRESHOLD = 4000;
// Per-schema flag so one tenant's recycle doesn't block others
const _recyclingInProgress = {};

async function checkAndRecycleReceiptNumbers(targetSchema, force = false) {
  const schema = targetSchema || getSchema();
  if (!schema || _recyclingInProgress[schema]) return;

  _recyclingInProgress[schema] = true;
  try {
    await db.withTransaction(async (q) => {
      // 1. Check max receipt_no in this tenant schema
      const maxRes = await q("SELECT COALESCE(MAX(receipt_no), 0) AS max_rcpt FROM transactions");
      const maxReceiptNo = (maxRes.rows && maxRes.rows[0]) ? parseInt(maxRes.rows[0].max_rcpt, 10) : 0;

      if (!force && maxReceiptNo < RCPT_RECYCLE_THRESHOLD) {
        return; // Threshold not reached
      }

      console.log(`[RECYCLE] Schema "${schema}": receipt_no (${maxReceiptNo}) reached threshold (${RCPT_RECYCLE_THRESHOLD}). Starting order cleanup & recycling...`);

      // 2. Identify the latest shift in cashier_shifts
      const shiftRes = await q("SELECT id, start_time, end_time, status FROM cashier_shifts ORDER BY id DESC LIMIT 1");
      const latestShift = (shiftRes.rows && shiftRes.rows[0]) ? shiftRes.rows[0] : null;

      let cutoffIso;
      if (latestShift && latestShift.start_time) {
        const sTime = latestShift.start_time;
        cutoffIso = sTime instanceof Date ? sTime.toISOString() : new Date(sTime).toISOString();
      } else {
        const todayStr = getUgandaTodayDateString();
        cutoffIso = new Date(todayStr + "T00:00:00+03:00").toISOString();
      }

      console.log(`[RECYCLE] Schema "${schema}": Keeping all orders from latest shift starting at: ${cutoffIso}`);

      // 3. Find transaction IDs to KEEP:
      // - Belongs to current/latest shift (transaction_date >= cutoffIso)
      // - Has pending payment (payment_status = 'PENDING')
      // - Linked to an active credit record with an unpaid balance (cr.balance > 0)
      const keptTxRes = await q(`
        SELECT id FROM transactions 
        WHERE transaction_date >= ? 
           OR payment_status = 'PENDING'
           OR id IN (
             SELECT po.transaction_id FROM pos_orders po 
             JOIN credit_records cr ON cr.pos_order_id = po.id 
             WHERE cr.balance > 0
           )
      `, [cutoffIso]);
      const keptTxIds = (keptTxRes.rows || []).map(r => r.id);

      // Find pos_order IDs to KEEP:
      // - Belongs to current/latest shift (order_date >= cutoffIso)
      // - Linked to a kept transaction
      // - Pending COD or INVOICE
      // - Linked to credit record with balance > 0
      const keptOrdersRes = await q(`
        SELECT id FROM pos_orders 
        WHERE order_date >= ? 
           OR (transaction_id IS NOT NULL AND transaction_id IN (
             SELECT id FROM transactions WHERE transaction_date >= ? OR payment_status = 'PENDING'
           ))
           OR payment_method IN ('COD', 'INVOICE')
           OR id IN (SELECT pos_order_id FROM credit_records WHERE balance > 0)
      `, [cutoffIso, cutoffIso]);
      const keptOrderIds = (keptOrdersRes.rows || []).map(r => r.id);

      console.log(`[RECYCLE] Schema "${schema}": Preserving ${keptTxIds.length} transaction(s) and ${keptOrderIds.length} order(s) from current shift.`);

      // 4. Delete old records from prior closed shifts
      if (keptOrderIds.length > 0) {
        const orderPlaceholders = keptOrderIds.map(() => "?").join(",");
        await q(`DELETE FROM order_items WHERE pos_order_id NOT IN (${orderPlaceholders})`, keptOrderIds);
        // NOTE: orderPlaceholders appears twice in query (order_id AND pos_order_id checks),
        // so keptOrderIds must be spread twice to match the total placeholder count.
        await q(`DELETE FROM deliveries WHERE (order_id NOT IN (${orderPlaceholders}) AND (pos_order_id IS NULL OR pos_order_id NOT IN (${orderPlaceholders}))) AND status IN ('Delivered', 'Cancelled')`, [...keptOrderIds, ...keptOrderIds]);
        await q(`DELETE FROM pos_orders WHERE id NOT IN (${orderPlaceholders})`, keptOrderIds);
      } else {
        await q("DELETE FROM order_items WHERE pos_order_id IN (SELECT id FROM pos_orders WHERE order_date < ?)", [cutoffIso]);
        await q("DELETE FROM deliveries WHERE created_at < ? AND status IN ('Delivered', 'Cancelled')", [cutoffIso]);
        await q("DELETE FROM pos_orders WHERE order_date < ?", [cutoffIso]);
      }

      if (keptTxIds.length > 0) {
        const txPlaceholders = keptTxIds.map(() => "?").join(",");
        await q(`DELETE FROM sold_barcodes WHERE transaction_id NOT IN (${txPlaceholders})`, keptTxIds);
        await q(`DELETE FROM transactions WHERE id NOT IN (${txPlaceholders})`, keptTxIds);
      } else {
        await q("DELETE FROM sold_barcodes WHERE transaction_id IN (SELECT id FROM transactions WHERE transaction_date < ?)", [cutoffIso]);
        await q("DELETE FROM transactions WHERE transaction_date < ?", [cutoffIso]);
      }

      // Clear old recycled IDs
      await q("DELETE FROM recycled_transaction_ids").catch(() => {});

      // 5. Reset receipt_no_seq to start back at 1 (0001)
      if (db.pool) {
        await q("SELECT setval('receipt_no_seq', 1, false)");
      }

      console.log(`[RECYCLE] Schema "${schema}": Successfully recycled receipt numbers to start at 0001!`);
    });

    // 6. Bust cache & notify clients
    bustCache(schema, "transactions", "finance_summary", "products");
    emitToTenant(schema, "db_updated", { module: "transactions" });
    emitToTenant(schema, "db_updated", { module: "pos" });
    emitToTenant(schema, "db_updated", { module: "deliveries" });

  } catch (err) {
    console.error(`[RECYCLE ERROR] Failed for schema "${schema}":`, err.message);
  } finally {
    _recyclingInProgress[schema] = false;
  }
}

const checkoutHandlerFn = async (req, res) => {
  const currentSchema = getSchema();
  if (currentSchema === "public" && req.user && req.user.role !== "TECH") {
    console.error(`[CHECKOUT BLOCKED] Attempted write to public schema by non-TECH user ${req.user.id} (${req.user.name})`);
    return res.status(403).json({ error: "Invalid tenant schema context. Please refresh or re-login." });
  }

  const {
    total_amount,
    items,
    payment_method = "CASH",
    amount_paid,
    buyer_name,
    buyer_phone,
    promised_date,
    is_delivery,
    delivery_address,
    driver_name,
    served_by,
    waiter_id,
    client_uuid,
  } = req.body;
  // If the requesting user is a Waiter, attribute the order to the open shift cashier (if any).
  // Waiters take orders but don't cash out — the cashier on shift is accountable for the drawer.
  let cashier_id = req.user.id;
  const isReqUserWaiterForCheckout = req.user && req.user.role && req.user.role.toUpperCase() === "WAITER";
  if (isReqUserWaiterForCheckout) {
    const openShiftRow = await new Promise((resolve) => {
      db.get(
        "SELECT cashier_id FROM cashier_shifts WHERE status = 'OPEN' AND end_time IS NULL ORDER BY id DESC LIMIT 1",
        [],
        (err, row) => resolve(row || null)
      );
    });
    if (openShiftRow && openShiftRow.cashier_id) {
      cashier_id = openShiftRow.cashier_id;
    }
  }

  const trimmedUuid = client_uuid ? String(client_uuid).trim() : null;

  // Fast-path in-memory idempotency check (stops rapid double-clicks / network retries)
  if (trimmedUuid && recentCheckouts.has(trimmedUuid)) {
    console.log(`[Checkout] Intercepted duplicate in-memory submit for client_uuid: ${trimmedUuid}`);
    return res.json(recentCheckouts.get(trimmedUuid).result);
  }

  // Database check for duplicate client_uuid
  if (trimmedUuid) {
    const existing = await new Promise((resolve) => {
      db.get(
        "SELECT id AS pos_order_id, transaction_id, invoice_number, total_amount FROM pos_orders WHERE client_uuid = ?",
        [trimmedUuid],
        (err, row) => resolve(row)
      );
    });
    if (existing) {
      console.log(`[Checkout] Intercepted duplicate DB order for client_uuid: ${trimmedUuid}`);
      let receipt_no = existing.transaction_id;
      try {
        const rnResult = await new Promise((resolve, reject) => {
          db.get("SELECT receipt_no FROM transactions WHERE id = ?", [existing.transaction_id], (err, row) => err ? reject(err) : resolve(row));
        });
        receipt_no = rnResult?.receipt_no || existing.transaction_id;
      } catch (_) {}
      const dupRes = {
        message: "Checkout successful!",
        transaction_id: existing.transaction_id,
        receipt_no,
        pos_order_id: existing.pos_order_id,
        invoice_number: existing.invoice_number
      };
      rememberCheckout(trimmedUuid, dupRes);
      return res.json(dupRes);
    }
  }

  const userRoleForShift = (req.user && req.user.role ? req.user.role : "").toUpperCase();
  if (userRoleForShift === "CASHIER") {
    const openShift = await new Promise((resolve) => {
      db.get(
        "SELECT id FROM cashier_shifts WHERE cashier_id = ? AND status = 'OPEN' AND end_time IS NULL ORDER BY id DESC LIMIT 1",
        [req.user.id],
        (err, row) => resolve(row || null)
      );
    });
    if (!openShift) {
      return res.status(403).json({ error: "Please start your shift before adding or processing orders." });
    }
  }

  const isReqUserWaiter = req.user && req.user.role && req.user.role.toUpperCase() === "WAITER";
  const userFirstName = (req.user && req.user.name ? req.user.name : "").trim().split(/\s+/)[0] || "";
  const effectiveServedBy = (served_by ? String(served_by).trim().split(/\s+/)[0] : "") || (isReqUserWaiter ? userFirstName : null);
  const effectiveWaiterId = waiter_id || (isReqUserWaiter ? req.user.id : null);
  const discount_amount = payment_method === "DISCOUNT"
    ? Math.max(0, (parseFloat(req.body.original_total || total_amount) || 0) - (parseFloat(amount_paid) || 0))
    : 0;

  const normalizeSplitMethod = (m) => {
    const raw = String(m || "").trim().toUpperCase();
    if (raw === "MOMO" || raw === "MOBILE MONEY" || raw === "MOBILE_MONEY") return "MOBILE MONEY";
    if (raw === "CARD" || raw === "VISA" || raw === "VISA / CARD") return "CARD";
    if (raw === "CREDIT") return "CREDIT";
    return "CASH";
  };
  const formatSplitLabel = (m) => {
    if (m === "MOBILE MONEY") return "Mobile Money";
    if (m === "CARD") return "Card";
    if (m === "CREDIT") return "Credit";
    return "Cash";
  };

  let split_first_method = "";
  let split_cash_amount = 0;
  let split_second_amount = 0;
  let split_second_method = "";
  if (payment_method === "SPLIT") {
    let m1 = normalizeSplitMethod(req.body.split_first_method || "CASH");
    let a1 = parseFloat(req.body.split_first_amount !== undefined ? req.body.split_first_amount : req.body.split_cash_amount) || 0;
    let m2 = normalizeSplitMethod(req.body.split_second_method || "MOBILE MONEY");
    let a2 = parseFloat(req.body.split_second_amount) || 0;

    if (m1 === m2) {
      return res.status(400).json({ error: "Split payment requires two different payment types." });
    }
    if (a1 < 0 || a2 < 0 || (a1 + a2) <= 0) {
      return res.status(400).json({ error: "Split payment amounts must be positive." });
    }
    if (m2 !== "CREDIT" && (a1 + a2) + 0.01 < total_amount) {
      return res.status(400).json({ error: "Split payment total is less than the order total." });
    }
    // Keep CASH in the first leg when one leg is CASH for backward compatibility
    if (m1 !== "CASH" && m2 === "CASH") {
      [m1, m2] = [m2, m1];
      [a1, a2] = [a2, a1];
    }
    split_first_method = m1;
    split_cash_amount = a1;
    split_second_method = m2;
    split_second_amount = a2;
  }

  if (!items || items.length === 0)
    return res.status(400).json({ error: "Cart is empty" });

  let paid = amount_paid !== undefined ? parseFloat(amount_paid) || 0 : total_amount;
  let payment_status = "PAID";
  const isCredit = (payment_method || "").toUpperCase() === "CREDIT";

  if (payment_method === "COD") {
    paid = 0;
    payment_status = "PENDING";
  } else if (payment_method === "INVOICE") {
    paid = 0;
    payment_status = "PENDING";
  } else if (payment_method === "DISCOUNT") {
    paid = amount_paid !== undefined ? parseFloat(amount_paid) || 0 : total_amount;
    payment_status = "PAID";
  } else if (payment_method === "SPLIT") {
    if (split_second_method === "CREDIT") {
      paid = split_cash_amount;
      payment_status = split_second_amount > 0 ? "PARTIAL" : "PAID";
    } else {
      paid = total_amount;
      payment_status = "PAID";
    }
  } else if (isCredit) {
    // If cashier entered total_amount as paid (or clicked EXACT), it represents full credit (0 deposit paid)
    if (paid >= total_amount) {
      paid = 0;
    }
    payment_status = paid === 0 ? "UNPAID" : "PARTIAL";
  }

  // INVOICE stores as COD in pos_orders (pending COD)
  const effectivePaymentMethod = payment_method === "INVOICE" ? "COD" : payment_method;
  // INVOICE must never create a transport/delivery record
  const effectiveIsDelivery = payment_method === "INVOICE" ? false : is_delivery;

  try {
    // Ensure split_first_method exists on this schema before inserting into pos_orders
    if (!ensureCashierShiftsSchema._splitColsEnsured) ensureCashierShiftsSchema._splitColsEnsured = new Set();
    if (!ensureCashierShiftsSchema._splitColsEnsured.has(currentSchema)) {
      const alterSql = Boolean(db.pool)
        ? "ALTER TABLE pos_orders ADD COLUMN IF NOT EXISTS split_first_method TEXT DEFAULT 'CASH'"
        : "ALTER TABLE pos_orders ADD COLUMN split_first_method TEXT DEFAULT 'CASH'";
      await new Promise((resolve) => db.run(alterSql, [], () => resolve()));
      ensureCashierShiftsSchema._splitColsEnsured.add(currentSchema);
    }

    // ── 1. Claim a recycled receipt ID if one is available ─────────────────
    // Done OUTSIDE the transaction so we don't hold a lock while deciding
    let recycledId = null;
    await new Promise((resolve) => {
      db.get("SELECT id FROM recycled_transaction_ids ORDER BY id ASC LIMIT 1", [], (err, row) => {
        if (!err && row) {
          recycledId = row.id;
          // Consume it immediately — best-effort, ignore errors
          db.run("DELETE FROM recycled_transaction_ids WHERE id = ?", [recycledId], () => {});
        }
        resolve();
      });
    });

    // ── 2. Run all DB writes inside a single atomic transaction ─────────────
    const { transaction_id, pos_order_id, invoice_number, receipt_no: txReceiptNo, already_done } = await db.withTransaction(async (q) => {
      // Race condition check inside transaction lock
      if (trimmedUuid) {
        const raceCheck = await q("SELECT id AS pos_order_id, transaction_id, invoice_number FROM pos_orders WHERE client_uuid = ?", [trimmedUuid]);
        if (raceCheck.rows && raceCheck.rows.length > 0) {
          const r = raceCheck.rows[0];
          return {
            already_done: true,
            transaction_id: r.transaction_id,
            pos_order_id: r.pos_order_id,
            invoice_number: r.invoice_number
          };
        }
      }

      const now = new Date().toISOString();
      let description;
      if (payment_method === "INVOICE") {
        description = "POS Sale (COD - Pending Invoice)";
      } else if (payment_method === "DISCOUNT") {
        description = `POS Sale (DISCOUNT: UGX ${paid.toLocaleString()})`;
      } else if (payment_method === "SPLIT") {
        const isSplitCredit = split_second_method === "CREDIT";
        description = `POS Sale (SPLIT: ${formatSplitLabel(split_first_method)} UGX ${split_cash_amount.toLocaleString()} + ${formatSplitLabel(split_second_method)} UGX ${split_second_amount.toLocaleString()}${isSplitCredit && buyer_name ? ` - ${buyer_name}` : ""})`;
      } else if (isCredit) {
        const creditBuyer = (buyer_name || "Customer").trim();
        description = paid > 0
          ? `POS Sale (CREDIT: ${creditBuyer} paid UGX ${paid.toLocaleString()} deposit)`
          : `POS Sale (CREDIT: ${creditBuyer})`;
      } else {
        description = `POS Sale (${payment_method})`;
      }
      const txAmount = (payment_method === "COD" || payment_method === "INVOICE" || isCredit)
        ? total_amount : paid;
      const txType = isCredit ? "GOODS_ON_CREDIT" : "INCOME";

      // INSERT transaction — receipt_no is assigned atomically by the DB trigger/sequence.
      const isPg = Boolean(db.pool);
      let txResult;
      if (recycledId) {
        const sql = isPg
          ? "INSERT INTO transactions (id, amount, type, description, recorded_by, transaction_date, payment_status) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id, receipt_no"
          : "INSERT INTO transactions (id, amount, type, description, recorded_by, transaction_date, payment_status) VALUES (?, ?, ?, ?, ?, ?, ?)";
        txResult = await q(sql, [recycledId, txAmount, txType, description, cashier_id, now, payment_status]);
        txResult.lastID = (txResult.rows && txResult.rows[0] && txResult.rows[0].id) || txResult.lastID || recycledId;
      } else {
        const sql = isPg
          ? "INSERT INTO transactions (amount, type, description, recorded_by, transaction_date, payment_status) VALUES (?, ?, ?, ?, ?, ?) RETURNING id, receipt_no"
          : "INSERT INTO transactions (amount, type, description, recorded_by, transaction_date, payment_status) VALUES (?, ?, ?, ?, ?, ?)";
        txResult = await q(sql, [txAmount, txType, description, cashier_id, now, payment_status]);
      }
      const transaction_id = (txResult.rows && txResult.rows[0] && txResult.rows[0].id) || txResult.lastID;
      // Read the DB-assigned receipt_no (from RETURNING row, or fall back to a SELECT)
      let assignedReceiptNo = (txResult.rows && txResult.rows[0]) ? txResult.rows[0].receipt_no : null;
      if (!assignedReceiptNo) {
        const rcptBack = await q("SELECT receipt_no FROM transactions WHERE id = ?", [transaction_id]);
        assignedReceiptNo = (rcptBack.rows && rcptBack.rows[0]) ? rcptBack.rows[0].receipt_no : transaction_id;
      }
      const nextReceiptNo = assignedReceiptNo || transaction_id;

      // INSERT pos_order — include buyer_name/buyer_phone, waiter tracking and sequential invoice_number
      // For DISCOUNT, the effective total for the order is whatever was inserted/paid
      const effectiveOrderTotal = payment_method === "DISCOUNT" ? paid : total_amount;

      let invoice_number = null;
      if (effectivePaymentMethod === "COD" || effectivePaymentMethod === "INVOICE") {
        const invRow = await q("SELECT COALESCE(MAX(invoice_number), 0) + 1 AS next_inv FROM pos_orders");
        invoice_number = (invRow.rows && invRow.rows.length > 0) ? parseInt(invRow.rows[0].next_inv) : 1;
      }

      const orderResult = await q(
        "INSERT INTO pos_orders (cashier_id, total_amount, transaction_id, payment_method, amount_paid, buyer_name, buyer_phone, served_by, waiter_id, invoice_number, discount_amount, client_uuid, split_cash_amount, split_second_amount, split_second_method, split_first_method) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        [cashier_id, effectiveOrderTotal, transaction_id, effectivePaymentMethod, paid, buyer_name || null, buyer_phone || null, effectiveServedBy || null, effectiveWaiterId || null, invoice_number, discount_amount, trimmedUuid, split_cash_amount, split_second_amount, split_second_method, split_first_method || "CASH"]
      );
      const pos_order_id = orderResult.lastID;

      if (payment_method === "SPLIT" && split_second_method === "CREDIT" && split_second_amount > 0) {
        await q(
          "INSERT INTO credit_records (buyer_name, buyer_phone, pos_order_id, total_amount, amount_paid, balance) VALUES (?, ?, ?, ?, ?, ?)",
          [buyer_name || "Customer", buyer_phone || "", pos_order_id, total_amount, split_cash_amount, split_second_amount]
        );
      }

      // Stock deductions (skip for Made-To-Order items where track_stock = 0)
      const cashierName = req.user ? (req.user.name || req.user.username || "Cashier") : "Cashier";
      const servedByLabel = effectiveServedBy || cashierName;
      for (const item of items) {
        if (item.track_stock === 0) continue; // Made-to-order or unlimited: no stock tracking
        // Fetch current stock BEFORE deduction using q()
        const stockBeforeRes = await q(
          "SELECT stock, track_stock FROM products WHERE id = ?",
          [item.id]
        );
        const prodRow = (stockBeforeRes.rows && stockBeforeRes.rows[0]) ? stockBeforeRes.rows[0] : null;
        if (prodRow && prodRow.track_stock === 0) continue; // Double-guard from DB: skip deduction
        const stockBeforeVal = prodRow ? prodRow.stock : null;
        await q(
          "UPDATE products SET stock = stock - ? WHERE id = ? AND stock >= ?",
          [item.qty, item.id, item.qty]
        );
        const stockAfter = stockBeforeVal !== null ? Math.max(0, stockBeforeVal - item.qty) : null;
        // Log stock movement INSIDE the transaction (correct schema context guaranteed)
        await q(
          `INSERT INTO stock_movements (product_id, product_name, movement_type, qty, stock_before, stock_after, note, performed_by) VALUES (?, ?, 'SALE', ?, ?, ?, ?, ?)`,
          [item.id, item.name, -item.qty, stockBeforeVal, stockAfter, `Sale #${transaction_id}`, servedByLabel]
        );
        if (item.barcodes && Array.isArray(item.barcodes)) {
          for (const bc of item.barcodes) {
            await q(
              "INSERT OR IGNORE INTO sold_barcodes (barcode, product_id, transaction_id) VALUES (?, ?, ?)",
              [bc, item.id, transaction_id]
            );
          }
        }
      }

      // CREDIT record
      if (isCredit) {
        const creditDeposit = Math.min(paid, total_amount);
        const balance = Math.max(0, total_amount - creditDeposit);
        await q(
          "INSERT INTO credit_records (buyer_name, buyer_phone, pos_order_id, total_amount, amount_paid, balance, promised_date) VALUES (?, ?, ?, ?, ?, ?, ?)",
          [buyer_name || "Walk-in", buyer_phone || "", pos_order_id, total_amount, creditDeposit, balance, req.body.promised_date || null]
        );
      }

      // Delivery record
      if (effectiveIsDelivery) {
        await q(
          "INSERT INTO deliveries (order_id, client_name, client_phone, client_location, status, driver_name) VALUES (?, ?, ?, ?, ?, ?)",
          [pos_order_id, buyer_name || "Customer", buyer_phone || "", delivery_address || "", "Pending", driver_name || null]
        );
      }

      // ── Insert order_items INSIDE transaction for complete atomicity ─────
      for (const item of items) {
        const itemTotal = (item.price || 0) * (item.qty || 1);
        await q(
          "INSERT INTO order_items (pos_order_id, product_id, product_name, qty, price, total) VALUES (?, ?, ?, ?, ?, ?)",
          [pos_order_id, item.id, item.name, item.qty, item.price, itemTotal]
        );
      }

      return { transaction_id, pos_order_id, invoice_number, receipt_no: nextReceiptNo, already_done: false };
    });

    if (already_done) {
      let receipt_no = transaction_id;
      try {
        const rnResult = await new Promise((resolve, reject) => {
          db.get("SELECT receipt_no FROM transactions WHERE id = ?", [transaction_id], (err, row) => err ? reject(err) : resolve(row));
        });
        receipt_no = rnResult?.receipt_no || transaction_id;
      } catch (_) {}
      const dupRes = { message: "Checkout successful!", transaction_id, receipt_no, pos_order_id, invoice_number };
      if (trimmedUuid) rememberCheckout(trimmedUuid, dupRes);
      return res.json(dupRes);
    }

    // ── 4. Emit real-time updates (tenant-isolated) ──────────────────────────
    const currentSchema = getSchema();
    emitAndBust("transactions", "finance_summary");
    emitAndBust("products", "products");
    emitToTenant(currentSchema, "db_updated", { module: "pos" });
    if (isCredit) {
      emitAndBust("credits", "credits");
      emitToTenant(currentSchema, "db_updated", { module: "credits" });
    }
    if (effectiveIsDelivery || effectivePaymentMethod === "COD") {
      emitToTenant(currentSchema, "db_updated", { module: "deliveries" });
    }

    const receipt_no = txReceiptNo || transaction_id;
    const successRes = { message: "Checkout successful!", transaction_id, receipt_no, pos_order_id, invoice_number };
    if (trimmedUuid) rememberCheckout(trimmedUuid, successRes);

    if (Number(receipt_no) >= RCPT_RECYCLE_THRESHOLD) {
      setTimeout(() => {
        checkAndRecycleReceiptNumbers(currentSchema).catch((e) => console.error(e));
      }, 500);
    }

    res.json(successRes);

  } catch (err) {
    console.error("[CHECKOUT] Error:", err.message);
    res.status(500).json({ error: "Checkout failed: " + err.message });
  }
};

_checkoutCoreHandler = checkoutHandlerFn;
app.post("/api/checkout", authenticateToken, checkoutHandlerFn);

// ── CASHIER SHIFTS MANAGEMENT ──────────────────────────────────────────
const _ensuredCashierShiftSchemas = new Set();
function ensureCashierShiftsSchema(callback) {
  const schema = getSchema();
  if (_ensuredCashierShiftSchemas.has(schema)) {
    if (typeof callback === "function") callback();
    return;
  }
  db.run(`CREATE TABLE IF NOT EXISTS cashier_shifts (
      id SERIAL PRIMARY KEY, cashier_id INTEGER, start_time TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      end_time TIMESTAMP, start_cash REAL DEFAULT 0, end_cash REAL DEFAULT 0, counted_cash REAL DEFAULT 0,
      difference REAL DEFAULT 0, cash_sales REAL DEFAULT 0, momo_sales REAL DEFAULT 0, total_sales REAL DEFAULT 0,
      expenses REAL DEFAULT 0, cash_in REAL DEFAULT 0, discount_amount REAL DEFAULT 0, invoice_collected REAL DEFAULT 0,
      status TEXT DEFAULT 'OPEN'
  )`, () => {
    db.run("ALTER TABLE cashier_shifts ADD COLUMN start_time TIMESTAMP", () => {});
    db.run("ALTER TABLE cashier_shifts ADD COLUMN counted_cash REAL DEFAULT 0", () => {});
    db.run("ALTER TABLE cashier_shifts ADD COLUMN difference REAL DEFAULT 0", () => {});
    db.run("ALTER TABLE cashier_shifts ADD COLUMN status TEXT DEFAULT 'OPEN'", () => {});
    db.run("ALTER TABLE cashier_shifts ADD COLUMN invoice_collected REAL DEFAULT 0", () => {});
    db.run("ALTER TABLE cashier_shifts ADD COLUMN cash_in REAL DEFAULT 0", () => {});
    db.run("ALTER TABLE cashier_shifts ADD COLUMN discount_amount REAL DEFAULT 0", () => {});
    db.run("ALTER TABLE cashier_shifts ADD COLUMN income_transactions REAL DEFAULT 0", () => {});
    db.run("ALTER TABLE cashier_shifts ALTER COLUMN end_time DROP DEFAULT", () => {});
    db.run("ALTER TABLE cashier_shifts ALTER COLUMN start_time SET DEFAULT CURRENT_TIMESTAMP", () => {});
    db.run("UPDATE cashier_shifts SET status = 'CLOSED' WHERE end_time IS NOT NULL AND status = 'OPEN'", () => {});
    db.run("ALTER TABLE cashier_shifts ADD COLUMN cashier_name TEXT", () => {});
    db.run("ALTER TABLE cashier_shifts ADD COLUMN register_name TEXT", () => {});
    db.run("ALTER TABLE pos_orders ADD COLUMN split_first_method TEXT DEFAULT 'CASH'", () => {});

    // Ensure store_tills table exists for configurable tills
    db.run(`CREATE TABLE IF NOT EXISTS store_tills (
        id SERIAL PRIMARY KEY,
        name TEXT UNIQUE NOT NULL,
        description TEXT,
        status TEXT DEFAULT 'ACTIVE',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`, () => {
      // Seed default tills if empty
      db.get("SELECT COUNT(*) as c FROM store_tills", [], (e, row) => {
        if (!e && row && row.c === 0) {
          db.run("INSERT INTO store_tills (name, description) VALUES ('Till 1', 'Main Checkout'), ('Till 2', 'Fast Lane / Express'), ('Till 3', 'Customer Service Counter') ON CONFLICT DO NOTHING", () => {});
        }
      });
    });

    // Ensure store_settings table exists for admin capacity limits
    db.run(`CREATE TABLE IF NOT EXISTS store_settings (
        key TEXT PRIMARY KEY,
        value TEXT
    )`, () => {
      db.run("INSERT INTO store_settings (key, value) VALUES ('max_tills_per_shift', '5') ON CONFLICT DO NOTHING", () => {});
      db.run("INSERT INTO store_settings (key, value) VALUES ('total_tills', '2') ON CONFLICT DO NOTHING", () => {});
      db.run("INSERT INTO store_settings (key, value) VALUES ('target_workers_capacity', '10') ON CONFLICT DO NOTHING", () => {});
    });

    _ensuredCashierShiftSchemas.add(schema);
    if (typeof callback === "function") callback();
  });
}

// 1. Get current active shift status (scoped to logged-in cashier)
app.get("/api/pos/current-shift", authenticateToken, (req, res) => {
  ensureCashierShiftsSchema(() => {
    const cashierId = req.user.id;
    db.get(
      "SELECT * FROM cashier_shifts WHERE cashier_id = ? AND status = 'OPEN' AND end_time IS NULL ORDER BY id DESC LIMIT 1",
      [cashierId],
      (err, row) => {
        if (err) return res.status(500).json({ error: err.message });
        res.json({ has_active_shift: !!row, shift: row || null });
      }
    );
  });
});

// 2. Start Shift API — Cashier / Staff starts shift with opening cash float (Supports multiple concurrent shifts across registers)
app.post("/api/pos/start-shift", authenticateToken, (req, res) => {
  ensureCashierShiftsSchema(async () => {
    const cashierId = req.user.id;
    const cashierName = req.user.name || "Cashier";
    const registerName = req.body.register_name ? String(req.body.register_name).trim() : "Till 1";
    const startCash = req.body.start_cash !== undefined ? parseFloat(req.body.start_cash) || 0 : 0;
    if (startCash < 0) {
      return res.status(400).json({ error: "Opening cash amount cannot be negative." });
    }

    // Check if THIS cashier already has an open shift
    db.get(
      "SELECT * FROM cashier_shifts WHERE cashier_id = ? AND status = 'OPEN' AND end_time IS NULL ORDER BY id DESC LIMIT 1",
      [cashierId],
      async (err, openShift) => {
        if (err) return res.status(500).json({ error: err.message });
        if (openShift) {
          return res.json({ success: true, message: "You already have an active shift running", shift: openShift });
        }

        // 1. Check max active tills per shift configured by Admin
        const settingsRow = await new Promise((r) => db.get("SELECT value FROM store_settings WHERE key = 'max_tills_per_shift'", [], (e, row) => r(row)));
        const maxTills = settingsRow && settingsRow.value ? parseInt(settingsRow.value, 10) : 5;

        const activeCountRow = await new Promise((r) => db.get("SELECT COUNT(*) as count FROM cashier_shifts WHERE status = 'OPEN' AND end_time IS NULL", [], (e, row) => r(row)));
        const activeCount = activeCountRow ? activeCountRow.count : 0;

        if (activeCount >= maxTills) {
          return res.status(400).json({
            error: `Maximum active tills capacity (${maxTills}) is currently in use for this shift. Please close an inactive shift or increase allowed tills in Settings.`
          });
        }

        // 2. Check if requested register_name is already occupied by an open shift
        const occupiedTill = await new Promise((r) => db.get(
          "SELECT cashier_name FROM cashier_shifts WHERE register_name = ? AND status = 'OPEN' AND end_time IS NULL AND cashier_id != ? LIMIT 1",
          [registerName, cashierId],
          (e, row) => r(row)
        ));
        if (occupiedTill) {
          return res.status(400).json({
            error: `Station '${registerName}' is already occupied by ${occupiedTill.cashier_name}. Please choose another register station.`
          });
        }

        const now = new Date().toISOString();
        db.run(
          "INSERT INTO cashier_shifts (cashier_id, cashier_name, register_name, start_cash, start_time, end_time, status) VALUES (?, ?, ?, ?, ?, NULL, 'OPEN')",
          [cashierId, cashierName, registerName, startCash, now],
          function (insertErr) {
            if (insertErr) return res.status(500).json({ error: insertErr.message });
            const shiftId = this.lastID;

            // Re-assign only unassigned pending COD / Invoice orders to the cashier opening the shift
            db.run(
              `UPDATE pos_orders SET cashier_id = ?
               WHERE cashier_id IS NULL AND id IN (
                 SELECT p.id FROM pos_orders p
                 JOIN transactions t ON p.transaction_id = t.id
                 WHERE p.payment_method IN ('COD', 'INVOICE') AND t.payment_status = 'PENDING'
               )`,
              [cashierId],
              (reassignErr) => {
                if (reassignErr) console.warn("[Start Shift] Could not reassign unassigned pending orders:", reassignErr.message);
              }
            );

            if (startCash > 0) {
              db.run(
                "INSERT INTO transactions (amount, type, description, recorded_by, transaction_date, payment_status) VALUES (?, 'INCOME', ?, ?, ?, 'PAID')",
                [startCash, `Opening Cash Float - ${cashierName} / ${registerName} (Shift #${shiftId})`, cashierId, now],
                () => {
                  emitAndBust("transactions", "finance_summary");
                }
              );
            }

            emitToTenant(getSchema(), "db_updated", { module: "shifts" });
            res.json({
              success: true,
              shift_id: shiftId,
              start_cash: startCash,
              start_time: now,
              cashier_name: cashierName,
              register_name: registerName
            });
          }
        );
      }
    );
  });
});

// Helper: Compute full shift financial summary across POS orders and finance transactions
async function computeShiftSummary(startTime, endTime = null, startCash = 0, countedCash = null, cashierId = null) {
  const startIso = startTime instanceof Date ? startTime.toISOString() : String(startTime || "");
  const endIso = endTime ? (endTime instanceof Date ? endTime.toISOString() : String(endTime)) : null;

  let orderDateClause = endIso ? "order_date >= ? AND order_date <= ?" : "order_date >= ?";
  const orderParams = endIso ? [startIso, endIso] : [startIso];
  if (cashierId !== null && cashierId !== undefined) {
    orderDateClause += " AND cashier_id = ?";
    orderParams.push(cashierId);
  }

  let txDateClause = endIso ? "transaction_date >= ? AND transaction_date <= ?" : "transaction_date >= ?";
  const txParams = endIso ? [startIso, endIso] : [startIso];
  if (cashierId !== null && cashierId !== undefined) {
    txDateClause += " AND recorded_by = ?";
    txParams.push(cashierId);
  }

  const [posRow, txRow] = await Promise.all([
    new Promise((resolve) => {
      db.get(
        `SELECT
          COALESCE(SUM(total_amount), 0) as total_sales,
          COALESCE(SUM(CASE
            WHEN (payment_method = 'CASH' OR payment_method = 'DISCOUNT') THEN total_amount
            WHEN payment_method = 'SPLIT' THEN (
              (CASE WHEN COALESCE(NULLIF(split_first_method, ''), 'CASH') = 'CASH' THEN COALESCE(split_cash_amount, 0) ELSE 0 END) +
              (CASE WHEN split_second_method = 'CASH' THEN COALESCE(split_second_amount, 0) ELSE 0 END)
            )
            WHEN payment_method = 'CREDIT' THEN COALESCE(amount_paid, 0)
            ELSE 0 END), 0) as cash_sales,
          COALESCE(SUM(CASE
            WHEN payment_method IN ('MOBILE MONEY', 'MOMO', 'CARD') THEN total_amount
            WHEN payment_method = 'SPLIT' THEN (
              (CASE WHEN COALESCE(NULLIF(split_first_method, ''), 'CASH') IN ('MOBILE MONEY', 'MOMO', 'CARD') THEN COALESCE(split_cash_amount, 0) ELSE 0 END) +
              (CASE WHEN split_second_method IN ('MOBILE MONEY', 'MOMO', 'CARD') THEN COALESCE(split_second_amount, 0) ELSE 0 END)
            )
            ELSE 0 END), 0) as momo_sales,
          COALESCE(SUM(CASE WHEN payment_method IN ('COD','INVOICE') THEN total_amount ELSE 0 END), 0) as invoice_collected,
          COALESCE(SUM(discount_amount), 0) as discount_amount
        FROM pos_orders WHERE ${orderDateClause}`,
        orderParams,
        (err, row) => {
          if (err) { console.error("[Shift Reconciliation] POS query error:", err.message); resolve({}); }
          else resolve(row || {});
        }
      );
    }),
    new Promise((resolve) => {
      db.get(
        `SELECT
          COALESCE(SUM(CASE WHEN type = 'EXPENSE' THEN amount ELSE 0 END), 0) as expenses,
          COALESCE(SUM(CASE WHEN (type = 'CASH_IN' OR type = 'FLOAT_IN') AND description NOT LIKE '%Opening Cash%' THEN amount ELSE 0 END), 0) as cash_in,
          COALESCE(SUM(CASE WHEN type = 'INCOME' AND description NOT LIKE 'POS Sale%' AND description NOT LIKE '%Opening Cash%' THEN amount ELSE 0 END), 0) as income_transactions
        FROM transactions WHERE ${txDateClause}`,
        txParams,
        (err, row) => {
          if (err) { console.error("[Shift Reconciliation] TX query error:", err.message); resolve({}); }
          else resolve(row || {});
        }
      );
    })
  ]);

  const cashSales          = Number(posRow.cash_sales || 0);
  const momoSales          = Number(posRow.momo_sales || 0);
  const totalSales         = Number(posRow.total_sales || 0);
  const invoiceCollected   = Number(posRow.invoice_collected || 0);
  const discountAmount     = Number(posRow.discount_amount || 0);
  const expenses           = Number(txRow.expenses || 0);
  const cashIn             = Number(txRow.cash_in || 0);
  const incomeTransactions = Number(txRow.income_transactions || 0);

  const sCash = Number(startCash || 0);
  const cashInDrawer = sCash + cashSales + cashIn + incomeTransactions - expenses;
  const expectedCash = cashInDrawer + momoSales;
  const actualCounted = countedCash !== null && !isNaN(countedCash) ? countedCash : cashInDrawer;
  const difference = actualCounted - cashInDrawer;

  return {
    start_cash: sCash,
    cash_sales: cashSales,
    momo_sales: momoSales,
    total_sales: totalSales,
    expenses: expenses,
    cash_in: cashIn,
    invoice_collected: invoiceCollected,
    discount_amount: discountAmount,
    income_transactions: incomeTransactions,
    cash_in_drawer: cashInDrawer,
    expected_cash: expectedCash,
    end_cash: expectedCash,
    counted_cash: actualCounted,
    difference: difference
  };
}

// 2b. Shift Preview API — read-only reconciliation for cashier / staff to review before confirming end
app.post("/api/pos/shift-preview", authenticateToken, (req, res) => {
  ensureCashierShiftsSchema(() => {
    const cashierId = req.user.id;
    const countedCash = req.body.counted_cash !== undefined ? parseFloat(req.body.counted_cash) || 0 : null;

    db.get(
      "SELECT * FROM cashier_shifts WHERE cashier_id = ? AND status = 'OPEN' AND end_time IS NULL ORDER BY id DESC LIMIT 1",
      [cashierId],
      async (err, openShift) => {
        if (err) return res.status(500).json({ error: err.message });
        if (!openShift) {
          return res.status(400).json({ error: "No active shift found for your account. Please start your shift first." });
        }

        try {
          const summary = await computeShiftSummary(openShift.start_time, null, openShift.start_cash, countedCash, cashierId);
          res.json({
            preview: true,
            start_time: openShift.start_time,
            cashier_name: openShift.cashier_name || req.user.name || "Cashier",
            register_name: openShift.register_name || "Register",
            ...summary
          });
        } catch (e) {
          console.error("[Shift Preview] Calculation error:", e);
          res.status(500).json({ error: "Failed to calculate shift preview: " + e.message });
        }
      }
    );
  });
});

// 3. End Shift API — Cashier reconciles their own cash drawer and closes their own shift
app.post("/api/pos/end-shift", authenticateToken, (req, res) => {
  ensureCashierShiftsSchema(() => {
    const cashierId = req.user.id;
    const countedCash = req.body.counted_cash !== undefined ? parseFloat(req.body.counted_cash) || 0 : null;
    const previewData = req.body.preview || null;

    db.get(
      "SELECT * FROM cashier_shifts WHERE cashier_id = ? AND status = 'OPEN' AND end_time IS NULL ORDER BY id DESC LIMIT 1",
      [cashierId],
      async (err, openShift) => {
        if (err) return res.status(500).json({ error: err.message });
        if (!openShift) {
          return res.status(400).json({
            error: "No active shift found for your account. Please start your shift first.",
          });
        }

        const startTime = openShift.start_time;
        const startCash = Number(openShift.start_cash || 0);
        const shiftId = openShift.id;
        const endTimeNow = new Date().toISOString();

        try {
          // Compute final shift reconciliation FOR THIS CASHIER ONLY
          let summary = await computeShiftSummary(startTime, endTimeNow, startCash, countedCash, cashierId);

          if (summary.cash_sales === 0 && previewData && Number(previewData.cash_sales || 0) > 0) {
            console.warn("[End Shift] Preserving verified preview totals due to transient calculation discrepancy:", previewData.cash_sales);
            summary = {
              ...summary,
              cash_sales: Number(previewData.cash_sales || 0),
              momo_sales: Number(previewData.momo_sales || 0),
              total_sales: Number(previewData.total_sales || 0),
              expenses: Number(previewData.expenses || summary.expenses),
              end_cash: Number(previewData.end_cash || summary.end_cash),
              cash_in_drawer: Number(previewData.cash_in_drawer || summary.cash_in_drawer),
              difference: Number(previewData.difference || 0)
            };
          }

          // Save closed shift for THIS shift ID only (other cashiers keep running)
          await new Promise((resolve, reject) => {
            db.run(
              "UPDATE cashier_shifts SET end_time = ?, start_cash = ?, end_cash = ?, counted_cash = ?, difference = ?, cash_sales = ?, momo_sales = ?, total_sales = ?, expenses = ?, cash_in = ?, income_transactions = ?, discount_amount = ?, invoice_collected = ?, status = 'CLOSED' WHERE id = ? AND cashier_id = ?",
              [
                endTimeNow,
                summary.start_cash,
                summary.end_cash,
                summary.counted_cash,
                summary.difference,
                summary.cash_sales,
                summary.momo_sales,
                summary.total_sales,
                summary.expenses,
                summary.cash_in,
                summary.income_transactions,
                summary.discount_amount,
                summary.invoice_collected,
                shiftId,
                cashierId
              ],
              (upErr) => (upErr ? reject(upErr) : resolve())
            );
          });

          emitToTenant(getSchema(), "db_updated", { module: "shifts" });

          res.json({
            start_time: startTime,
            end_time: endTimeNow,
            cashier_name: openShift.cashier_name || req.user.name || "Cashier",
            register_name: openShift.register_name || "Register",
            ...summary
          });
        } catch (procErr) {
          console.error("[End Shift Error]:", procErr);
          res.status(500).json({ error: "Failed to end shift: " + procErr.message });
        }
      }
    );
  });
});

// GET Shift Transactions — returns all transactions (cash-ins, expenses, POS orders) within this cashier's open shift window
app.get("/api/pos/shift-transactions", authenticateToken, (req, res) => {
  ensureCashierShiftsSchema(() => {
    const cashierId = req.user.id;
    db.get(
      "SELECT * FROM cashier_shifts WHERE cashier_id = ? AND status = 'OPEN' AND end_time IS NULL ORDER BY id DESC LIMIT 1",
      [cashierId],
      (err, shift) => {
        if (err) return res.status(500).json({ error: err.message });
        if (!shift) return res.json({ shift: null, transactions: [] });

        const startIso = shift.start_time;

        // Fetch finance transactions (CASH_IN, EXPENSE, INCOME) recorded by THIS cashier within shift window
        db.all(
          `SELECT
            id,
            type,
            amount,
            description,
            transaction_date as time,
            recorded_by
           FROM transactions
           WHERE transaction_date >= ? AND recorded_by = ?
           ORDER BY transaction_date ASC`,
          [startIso, cashierId],
          (err2, txRows) => {
            if (err2) return res.status(500).json({ error: err2.message });

            // Fetch POS orders placed by THIS cashier within shift window
            db.all(
              `SELECT
                id,
                'SALE' as type,
                total_amount as amount,
                COALESCE(customer_name, 'Walk-in') as description,
                payment_method,
                order_date as time,
                cashier_name as recorded_by
               FROM pos_orders
               WHERE order_date >= ? AND cashier_id = ?
               ORDER BY order_date ASC`,
              [startIso, cashierId],
              (err3, saleRows) => {
                if (err3) return res.status(500).json({ error: err3.message });

                // Merge and sort all by time
                const all = [...(txRows || []), ...(saleRows || [])].sort(
                  (a, b) => new Date(a.time) - new Date(b.time)
                );
                res.json({ shift, transactions: all });
              }
            );
          }
        );
      }
    );
  });
});

// GET All Active Shifts across the supermarket (for Manager/Admin overview or multi-register monitoring)
app.get("/api/pos/all-active-shifts", authenticateToken, (req, res) => {
  ensureCashierShiftsSchema(() => {
    db.all(
      `SELECT cs.*, COALESCE(NULLIF(TRIM(COALESCE(e.first_name,'') || ' ' || COALESCE(e.last_name,'')), ''), cs.cashier_name, 'Cashier #' || cs.cashier_id) as display_name
       FROM cashier_shifts cs
       LEFT JOIN employees e ON cs.cashier_id = e.id
       WHERE cs.status = 'OPEN' AND cs.end_time IS NULL
       ORDER BY cs.id ASC`,
      [],
      async (err, rows) => {
        if (err) return res.status(500).json({ error: err.message });
        const list = rows || [];
        const enriched = await Promise.all(list.map(async (sh) => {
          try {
            const sum = await computeShiftSummary(sh.start_time, null, sh.start_cash, null, sh.cashier_id);
            return { ...sh, ...sum };
          } catch (_) {
            return sh;
          }
        }));
        res.json({ active_shifts: enriched, count: enriched.length });
      }
    );
  });
});

// ── STORE TILLS & SHIFTS CONFIGURATION (ADMIN) ───────────────────────────
app.get("/api/pos/store-config", authenticateToken, (req, res) => {
  ensureCashierShiftsSchema(() => {
    db.all("SELECT key, value FROM store_settings", [], (err, settingRows) => {
      if (err) return res.status(500).json({ error: err.message });
      const settingsMap = {};
      (settingRows || []).forEach(r => { settingsMap[r.key] = r.value; });
      const totalTills  = parseInt(settingsMap.total_tills || "2", 10);
      const maxPerShift = parseInt(settingsMap.max_tills_per_shift || String(totalTills), 10);
      db.get("SELECT COUNT(*) as count FROM employees WHERE is_active = 1", [], (e3, empRow) => {
        const totalWorkers = empRow ? empRow.count : 0;
        db.all("SELECT register_name, cashier_name, start_time FROM cashier_shifts WHERE status = 'OPEN' AND end_time IS NULL", [], (e4, activeRows) => {
          const activeShifts  = activeRows || [];
          const occupiedTills = activeShifts.map(s => s.register_name);
          const tills = Array.from({ length: totalTills }, (_, i) => ({
            id: i + 1,
            name: `Till ${i + 1}`,
            occupied: occupiedTills.includes(`Till ${i + 1}`)
          }));
          res.json({
            tills,
            total_tills: totalTills,
            max_tills_per_shift: maxPerShift,
            workers_count: totalWorkers,
            active_shifts_count: activeShifts.length,
            active_shifts: activeShifts,
            occupied_tills: occupiedTills
          });
        });
      });
    });
  });
});;

app.post("/api/pos/store-config", authenticateToken, (req, res) => {
  const isAllowed = ["admin", "manager", "ceo", "tech"].includes((req.user.role || "").toLowerCase()) ||
    (req.user.permissions && req.user.permissions.can_edit_settings);
  if (!isAllowed) return res.status(403).json({ error: "Access Denied: Only Admins/Managers can configure store tills." });

  ensureCashierShiftsSchema(async () => {
    const { max_tills_per_shift, target_workers_capacity, total_tills } = req.body;

    try {
      if (total_tills !== undefined) {
        const val = Math.max(1, parseInt(total_tills, 10) || 2);
        await new Promise((resolve, reject) => {
          db.run(
            "INSERT INTO store_settings (key, value) VALUES ('total_tills', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            [String(val)],
            (err) => err ? reject(err) : resolve()
          );
        });
      }

      if (max_tills_per_shift !== undefined) {
        const val = Math.max(1, parseInt(max_tills_per_shift, 10) || 5);
        await new Promise((resolve, reject) => {
          db.run(
            "INSERT INTO store_settings (key, value) VALUES ('max_tills_per_shift', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            [String(val)],
            (err) => err ? reject(err) : resolve()
          );
        });
      }

      if (target_workers_capacity !== undefined) {
        const val = Math.max(1, parseInt(target_workers_capacity, 10) || 10);
        await new Promise((resolve, reject) => {
          db.run(
            "INSERT INTO store_settings (key, value) VALUES ('target_workers_capacity', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            [String(val)],
            (err) => err ? reject(err) : resolve()
          );
        });
      }

      if (new_till_name && new_till_name.trim()) {
        const tName = new_till_name.trim();
        const tDesc = (new_till_desc || "").trim();
        await new Promise((resolve, reject) => {
          db.run(
            "INSERT INTO store_tills (name, description) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET description = excluded.description, status = 'ACTIVE'",
            [tName, tDesc],
            (err) => err ? reject(err) : resolve()
          );
        });
      }

      emitToTenant(getSchema(), "db_updated", { module: "store_config" });
      res.json({ success: true, message: "Store tills and capacity configuration saved." });
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  });
});

app.delete("/api/pos/tills/:id", authenticateToken, (req, res) => {
  const isAllowed = ["admin", "manager", "ceo", "tech"].includes((req.user.role || "").toLowerCase()) ||
    (req.user.permissions && req.user.permissions.can_edit_settings);
  if (!isAllowed) return res.status(403).json({ error: "Access Denied." });

  ensureCashierShiftsSchema(() => {
    db.run("DELETE FROM store_tills WHERE id = ?", [req.params.id], function (err) {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ success: true, message: "Till deleted successfully" });
    });
  });
});

// ── ADMIN SHIFT DASHBOARD & EXACT SHIFT AUDIT ───────────────────────────
app.get("/api/pos/shifts", authenticateToken, (req, res) => {
  ensureCashierShiftsSchema(async () => {
    const { search, cashier_id, register_name, status, date, from_date, to_date, limit } = req.query;

    let whereClauses = ["1=1"];
    let params = [];

    // Filter by search: Exact shift ID (e.g. 12 or #12) or cashier/register name
    if (search && search.trim()) {
      const s = search.trim();
      const numMatch = s.replace("#", "").trim();
      if (/^\d+$/.test(numMatch)) {
        whereClauses.push("(cs.id = ? OR LOWER(cs.cashier_name) LIKE ? OR LOWER(cs.register_name) LIKE ?)");
        params.push(parseInt(numMatch, 10), `%${s.toLowerCase()}%`, `%${s.toLowerCase()}%`);
      } else {
        whereClauses.push("(LOWER(cs.cashier_name) LIKE ? OR LOWER(cs.register_name) LIKE ?)");
        params.push(`%${s.toLowerCase()}%`, `%${s.toLowerCase()}%`);
      }
    }

    if (cashier_id) {
      whereClauses.push("cs.cashier_id = ?");
      params.push(parseInt(cashier_id, 10));
    }

    if (register_name && register_name !== "ALL") {
      whereClauses.push("cs.register_name = ?");
      params.push(register_name);
    }

    if (status && status !== "ALL") {
      whereClauses.push("cs.status = ?");
      params.push(status.toUpperCase());
    }

    if (date) {
      whereClauses.push("DATE(cs.start_time) = DATE(?)");
      params.push(date);
    } else {
      if (from_date) {
        whereClauses.push("DATE(cs.start_time) >= DATE(?)");
        params.push(from_date);
      }
      if (to_date) {
        whereClauses.push("DATE(cs.start_time) <= DATE(?)");
        params.push(to_date);
      }
    }

    const maxRows = parseInt(limit, 10) || 100;
    const sql = `
      SELECT cs.*, COALESCE(NULLIF(TRIM(COALESCE(e.first_name,'') || ' ' || COALESCE(e.last_name,'')), ''), cs.cashier_name, 'Cashier #' || cs.cashier_id) as display_name
      FROM cashier_shifts cs
      LEFT JOIN employees e ON cs.cashier_id = e.id
      WHERE ${whereClauses.join(" AND ")}
      ORDER BY cs.id DESC
      LIMIT ?
    `;

    db.all(sql, [...params, maxRows], async (err, rows) => {
      if (err) return res.status(500).json({ error: err.message });
      const list = rows || [];

      // For open shifts, compute live totals so admin sees accurate live figures
      const enriched = await Promise.all(list.map(async (sh) => {
        if (sh.status === "OPEN" && !sh.end_time) {
          try {
            const sum = await computeShiftSummary(sh.start_time, null, sh.start_cash, null, sh.cashier_id);
            return { ...sh, ...sum };
          } catch (_) {
            return sh;
          }
        }
        return sh;
      }));

      // Compute aggregate totals across all filtered shifts
      let totalSales = 0;
      let totalCashSales = 0;
      let totalMomoSales = 0;
      let totalExpectedDrawer = 0;
      let totalCounted = 0;
      let totalDiff = 0;
      let openCount = 0;
      let closedCount = 0;

      for (const sh of enriched) {
        totalSales += Number(sh.total_sales || 0);
        totalCashSales += Number(sh.cash_sales || 0);
        totalMomoSales += Number(sh.momo_sales || 0);
        totalExpectedDrawer += Number(sh.cash_in_drawer || sh.end_cash || 0);
        totalCounted += Number(sh.counted_cash || 0);
        totalDiff += Number(sh.difference || 0);
        if (sh.status === "OPEN") openCount++;
        else closedCount++;
      }

      res.json({
        shifts: enriched,
        totals: {
          total_shifts: enriched.length,
          total_sales: totalSales,
          total_cash_sales: totalCashSales,
          total_momo_sales: totalMomoSales,
          total_expected_drawer: totalExpectedDrawer,
          total_counted: totalCounted,
          total_difference: totalDiff,
          open_shifts_count: openCount,
          closed_shifts_count: closedCount
        }
      });
    });
  });
});

// GET Exact Shift Details (Full audit of orders, payments, receipts, and cash movements)
app.get("/api/pos/shifts/:id", authenticateToken, (req, res) => {
  ensureCashierShiftsSchema(async () => {
    const shiftId = parseInt(req.params.id, 10);
    if (isNaN(shiftId)) return res.status(400).json({ error: "Invalid shift ID" });

    db.get(
      `SELECT cs.*, COALESCE(NULLIF(TRIM(COALESCE(e.first_name,'') || ' ' || COALESCE(e.last_name,'')), ''), cs.cashier_name, 'Cashier #' || cs.cashier_id) as display_name
       FROM cashier_shifts cs
       LEFT JOIN employees e ON cs.cashier_id = e.id
       WHERE cs.id = ?`,
      [shiftId],
      async (err, shift) => {
        if (err) return res.status(500).json({ error: err.message });
        if (!shift) return res.status(404).json({ error: "Shift not found" });

        const startIso = shift.start_time;
        const endIso = shift.end_time || new Date().toISOString();

        // If shift is currently open, compute live summary
        let activeSummary = {};
        if (shift.status === "OPEN" && !shift.end_time) {
          try {
            activeSummary = await computeShiftSummary(startIso, null, shift.start_cash, null, shift.cashier_id);
          } catch (_) {}
        }
        const fullShift = { ...shift, ...activeSummary };

        // 1. Fetch POS orders for this cashier within shift window
        db.all(
          `SELECT
            id,
            transaction_id,
            total_amount,
            payment_method,
            buyer_name,
            buyer_phone,
            order_date,
            discount_amount
           FROM pos_orders
           WHERE order_date >= ? AND order_date <= ? AND cashier_id = ?
           ORDER BY order_date DESC`,
          [startIso, endIso, shift.cashier_id],
          (err2, orders) => {
            if (err2) return res.status(500).json({ error: err2.message });

            // 2. Fetch finance transactions (cash in, float additions, expense payouts)
            db.all(
              `SELECT
                id,
                type,
                amount,
                description,
                transaction_date,
                payment_status
               FROM transactions
               WHERE transaction_date >= ? AND transaction_date <= ? AND recorded_by = ?
               ORDER BY transaction_date DESC`,
              [startIso, endIso, shift.cashier_id],
              (err3, txs) => {
                if (err3) return res.status(500).json({ error: err3.message });

                res.json({
                  shift: fullShift,
                  orders: orders || [],
                  transactions: txs || [],
                  orders_count: (orders || []).length,
                  transactions_count: (txs || []).length
                });
              }
            );
          }
        );
      }
    );
  });
});

// POST Compare Shifts Side-by-Side
app.post("/api/pos/shifts/compare", authenticateToken, (req, res) => {
  ensureCashierShiftsSchema(async () => {
    const { shift_ids } = req.body;
    if (!shift_ids || !Array.isArray(shift_ids) || shift_ids.length < 2) {
      return res.status(400).json({ error: "Please select at least 2 shifts to compare." });
    }

    const placeholders = shift_ids.map(() => "?").join(",");
    db.all(
      `SELECT cs.*, COALESCE(NULLIF(TRIM(COALESCE(e.first_name,'') || ' ' || COALESCE(e.last_name,'')), ''), cs.cashier_name, 'Cashier #' || cs.cashier_id) as display_name
       FROM cashier_shifts cs
       LEFT JOIN employees e ON cs.cashier_id = e.id
       WHERE cs.id IN (${placeholders})
       ORDER BY cs.id ASC`,
      shift_ids,
      async (err, shifts) => {
        if (err) return res.status(500).json({ error: err.message });

        const results = await Promise.all((shifts || []).map(async (sh) => {
          let summary = sh;
          if (sh.status === "OPEN" && !sh.end_time) {
            try {
              const live = await computeShiftSummary(sh.start_time, null, sh.start_cash, null, sh.cashier_id);
              summary = { ...sh, ...live };
            } catch (_) {}
          }

          const endIso = sh.end_time || new Date().toISOString();
          const ordCountRow = await new Promise((r) => {
            db.get(
              "SELECT COUNT(*) as count FROM pos_orders WHERE order_date >= ? AND order_date <= ? AND cashier_id = ?",
              [sh.start_time, endIso, sh.cashier_id],
              (e, row) => r(row)
            );
          });
          const orderCount = ordCountRow ? ordCountRow.count : 0;
          const avgOrderValue = orderCount > 0 ? Math.round(Number(summary.total_sales || 0) / orderCount) : 0;

          const startMs = new Date(sh.start_time).getTime();
          const endMs = new Date(endIso).getTime();
          const durationMinutes = Math.max(0, Math.round((endMs - startMs) / 60000));
          const hours = Math.floor(durationMinutes / 60);
          const mins = durationMinutes % 60;

          return {
            ...summary,
            orders_count: orderCount,
            avg_order_value: avgOrderValue,
            duration_minutes: durationMinutes,
            duration_text: `${hours}h ${mins}m`
          };
        }));

        res.json({ comparison: results });
      }
    );
  });
});

// Record Cash Addition / Float to Drawer (Cashier receives money for change or float)
app.post("/api/pos/cash-in", authenticateToken, (req, res) => {
  const userRole = (req.user && req.user.role ? req.user.role : "").toUpperCase();
  // ONLY CASHIER can add float to the till
  const canAddCashIn = userRole === "CASHIER" || req.user.name === "System Technician";
  if (!canAddCashIn) {
    return res.status(403).json({ error: "Only the cashier on duty can add cash float to the till." });
  }

  const { amount, purpose, authorized_by, notes } = req.body;
  const numAmount = parseFloat(amount);
  if (!numAmount || numAmount <= 0) {
    return res.status(400).json({ error: "A valid positive amount is required." });
  }

  const p = purpose || "Cash Drawer Float / Change";
  const auth = authorized_by || req.user.name || "Admin";
  const desc = `Cash In | ${p} (Auth: ${auth})${notes ? " - " + notes : ""}`;

  db.run(
    "INSERT INTO transactions (amount, type, description, recorded_by, transaction_date) VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)",
    [numAmount, "CASH_IN", desc, req.user.id],
    function (err) {
      if (err) return res.status(500).json({ error: err.message });
      emitAndBust("transactions", "finance_summary");
      res.json({
        id: this.lastID,
        message: "Cash added to drawer successfully",
        amount: numAmount,
        purpose: p,
        authorized_by: auth
      });
    }
  );
});

// Get order items by pos_order_id (used when cashier collects payment for a pending invoice)
app.get("/api/pos_orders/:id/items", authenticateToken, (req, res) => {
  const orderId = parseInt(req.params.id, 10);
  if (isNaN(orderId)) return res.json([]);
  db.all(
    `SELECT oi.product_id as id, oi.product_name as name, oi.qty, oi.price, oi.total
     FROM order_items oi WHERE oi.pos_order_id = ?`,
    [orderId],
    (err, items) => {
      if (err) return res.status(500).json({ error: err.message });
      res.json(items || []);
    }
  );
});

// Update items of a pending POS order (Cashier edit)
app.put("/api/pos_orders/:id/items", authenticateToken, async (req, res) => {
  const posOrderId = req.params.id;
  const { items } = req.body;
  if (!items || !Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: "Order must have at least one item." });
  }

  const userRoleNow = (req.user && req.user.role ? req.user.role : "").toUpperCase();
  if (userRoleNow === "CASHIER") {
    const openShift = await new Promise((resolve) => {
      db.get(
        "SELECT id FROM cashier_shifts WHERE cashier_id = ? AND status = 'OPEN' AND end_time IS NULL ORDER BY id DESC LIMIT 1",
        [req.user.id],
        (err, row) => resolve(row || null)
      );
    });
    if (!openShift) {
      return res.status(403).json({ error: "Please start your shift before editing orders." });
    }
  }

  const cashierName = req.user ? (req.user.name || req.user.username || "Cashier") : "Cashier";

  try {
    let newTotal = 0;
    await db.withTransaction(async (q) => {
      const ordRes = await q("SELECT * FROM pos_orders WHERE id = ?", [posOrderId]);
      if (!ordRes.rows || ordRes.rows.length === 0) {
        throw new Error("Order not found");
      }
      const order = ordRes.rows[0];

      // Get existing items
      const existRes = await q("SELECT * FROM order_items WHERE pos_order_id = ?", [posOrderId]);
      const existingItems = existRes.rows || [];

      // Map existing quantities by product_id
      const existingQtyByPid = {};
      const existingNamesByPid = {};
      for (const oldItem of existingItems) {
        const pid = oldItem.product_id;
        if (pid) {
          existingQtyByPid[pid] = (existingQtyByPid[pid] || 0) + (parseInt(oldItem.qty) || 0);
          existingNamesByPid[pid] = oldItem.product_name;
        }
      }

      // Map new quantities by product_id
      const newQtyByPid = {};
      const newNamesByPid = {};
      newTotal = 0;
      for (const item of items) {
        const pid = item.product_id || item.id;
        const qty = parseInt(item.qty) || 1;
        const price = parseFloat(item.price) || 0;
        newTotal += (qty * price);
        if (pid) {
          newQtyByPid[pid] = (newQtyByPid[pid] || 0) + qty;
          newNamesByPid[pid] = item.product_name || item.name;
        }
      }

      // SERVER-SIDE GUARD: Once an order is saved, original items cannot be
      // removed or have their quantity reduced UNLESS user is Admin or CEO.
      const isUserAdminOrCEO = [
        "CEO",
        "ADMIN",
        "TECH",
        "MANAGER",
        "SUPERVISOR",
      ].includes(userRoleNow) ||
        userRoleNow.includes("ADMIN") ||
        userRoleNow.includes("TECH") ||
        (req.user && req.user.prefix && String(req.user.prefix).endsWith("000"));

      if (!isUserAdminOrCEO) {
        for (const [pidStr, origQty] of Object.entries(existingQtyByPid)) {
          const pid = parseInt(pidStr, 10);
          if (!pid) continue;
          const newQty = newQtyByPid[pid] || 0;
          if (newQty < origQty) {
            const itemName = existingNamesByPid[pidStr] || `Product #${pid}`;
            throw new Error(
              `Cannot reduce "${itemName}" from ${origQty} to ${newQty}. ` +
              `Saved order items can only be reduced or removed by an Admin or CEO.`
            );
          }
        }
      }

      // Reconcile stock by calculating net differences (delta)
      const allProductIds = Array.from(new Set([
        ...Object.keys(existingQtyByPid),
        ...Object.keys(newQtyByPid)
      ]));

      for (const pidStr of allProductIds) {
        const pid = parseInt(pidStr);
        if (!pid) continue;
        const oldQty = existingQtyByPid[pid] || 0;
        const newQty = newQtyByPid[pid] || 0;
        const delta = newQty - oldQty;

        if (delta !== 0) {
          const prodRes = await q("SELECT id, name, track_stock, stock FROM products WHERE id = ?", [pid]);
          if (prodRes.rows && prodRes.rows.length > 0) {
            const prod = prodRes.rows[0];
            if (prod.track_stock !== 0) {
              const stockBefore = prod.stock;
              if (delta > 0) {
                // More items added -> deduct stock
                await q("UPDATE products SET stock = stock - ? WHERE id = ?", [delta, pid]);
                const stockAfter = Math.max(0, stockBefore - delta);
                await q(
                  "INSERT INTO stock_movements (product_id, product_name, movement_type, qty, stock_before, stock_after, note, performed_by) VALUES (?, ?, 'SALE', ?, ?, ?, ?, ?)",
                  [pid, prod.name || newNamesByPid[pid] || "Product", -delta, stockBefore, stockAfter, `Added to Order #${posOrderId}`, cashierName]
                ).catch((e) => console.error("[stock_movements] SALE edit error:", e.message));
              } else {
                // Items reduced -> restore stock
                const restoreQty = Math.abs(delta);
                await q("UPDATE products SET stock = stock + ? WHERE id = ?", [restoreQty, pid]);
                const stockAfter = stockBefore + restoreQty;
                await q(
                  "INSERT INTO stock_movements (product_id, product_name, movement_type, qty, stock_before, stock_after, note, performed_by) VALUES (?, ?, 'ADJUSTMENT', ?, ?, ?, ?, ?)",
                  [pid, prod.name || existingNamesByPid[pid] || "Product", restoreQty, stockBefore, stockAfter, `Reduced in Order #${posOrderId}`, cashierName]
                ).catch((e) => console.error("[stock_movements] ADJUSTMENT edit error:", e.message));
              }
            }
          }
        }
      }

      // Atomic replace of order_items
      await q("DELETE FROM order_items WHERE pos_order_id = ?", [posOrderId]);
      for (const item of items) {
        const pid = item.product_id || item.id;
        const pname = item.product_name || item.name;
        const qty = parseInt(item.qty) || 1;
        const price = parseFloat(item.price) || 0;
        const total = qty * price;
        await q(
          "INSERT INTO order_items (pos_order_id, product_id, product_name, qty, price, total) VALUES (?, ?, ?, ?, ?, ?)",
          [posOrderId, pid, pname, qty, price, total]
        );
      }

      // Update pos_orders, transaction & deliveries
      await q("UPDATE pos_orders SET total_amount = ? WHERE id = ?", [newTotal, posOrderId]);
      if (order.transaction_id) {
        await q("UPDATE transactions SET amount = ? WHERE id = ?", [newTotal, order.transaction_id]);
      }
      await q("UPDATE deliveries SET total_amount = ? WHERE pos_order_id = ? OR order_id = ?", [newTotal, posOrderId, posOrderId]).catch(() => {});
    });

    emitAndBust("products", "products");
    emitAndBust("transactions", "finance_summary");
    const currentSchema = getSchema();
    emitToTenant(currentSchema, "db_updated", { module: "deliveries" });
    emitToTenant(currentSchema, "db_updated", { module: "pos" });

    res.json({ success: true, message: "Order updated successfully", total_amount: newTotal });
  } catch (err) {
    console.error("Edit order error:", err);
    res.status(err.message === "Order not found" ? 404 : 500).json({ error: err.message });
  }
});

app.get("/api/pos_orders/:id", authenticateToken, (req, res) => {
  db.get(
    `SELECT p.*, COALESCE(p.served_by, CASE WHEN LOWER(ew.role) = 'waiter' THEN ew.first_name WHEN LOWER(ec.role) = 'waiter' THEN ec.first_name ELSE NULL END) as served_by
     FROM pos_orders p
     LEFT JOIN employees ew ON p.waiter_id = ew.id
     LEFT JOIN employees ec ON p.cashier_id = ec.id
     WHERE p.id = ?`,
    [req.params.id],
    (err, order) => {
      if (err) return res.status(500).json({ error: err.message });
      if (!order) return res.status(404).json({ error: "Order not found" });
      res.json(order);
    }
  );
});

app.get("/api/pos_orders/tx/:transaction_id", authenticateToken, (req, res) => {
  const txId = req.params.transaction_id;
  db.get(
    `
        SELECT p.*, CASE WHEN p.cashier_id = 9999 THEN 'System Technician' ELSE COALESCE(NULLIF(e.nickname,''), e.first_name || ' ' || e.last_name) END AS cashier_name,
               COALESCE(t.receipt_no, p.transaction_id) AS receipt_no
        FROM pos_orders p
        LEFT JOIN transactions t ON p.transaction_id = t.id
        LEFT JOIN employees e ON p.cashier_id = e.id
        WHERE p.transaction_id = ?
    `,
    [txId],
    (err, order) => {
      if (err) return res.status(500).json({ error: err.message });
      if (!order)
        return res
          .status(404)
          .json({ error: "Order not found for this transaction" });

      db.all(
        `SELECT * FROM order_items WHERE pos_order_id = ?`,
        [order.id],
        (err2, items) => {
          if (err2) return res.status(500).json({ error: err2.message });
          order.items = items || [];
          res.json(order);
        },
      );
    },
  );
});

app.get("/api/reports/sme-cashier", authenticateToken, (req, res) => {
  const { start_date, end_date, cashier_id } = req.query;
  if (!start_date || !end_date)
    return res.status(400).json({ error: "Start and end dates required" });

  // Convert user-supplied local Uganda dates (UTC+3) to ISO bounds
  const { startIso, endIso } = getUgandaDateRangeIso(start_date, end_date);

  // ── 1. POS orders: aggregate income/sales totals grouped by cashier_id
  const posParams = cashier_id ? [startIso, endIso, cashier_id] : [startIso, endIso];
  const posFilter = cashier_id ? " AND po.cashier_id = ?" : "";
  const posSql = `
    SELECT
      po.cashier_id,
      COUNT(po.id) as orders_count,
      COUNT(CASE WHEN po.payment_method NOT IN ('CREDIT', 'COD', 'INVOICE') OR COALESCE(po.amount_paid, 0) > 0 THEN po.id END) as income_count,
      COALESCE(SUM(po.total_amount), 0) as total_sales,
      COALESCE(SUM(CASE
        WHEN (po.payment_method = 'CASH' OR po.payment_method = 'DISCOUNT') THEN po.total_amount
        WHEN po.payment_method = 'SPLIT' THEN (
          (CASE WHEN COALESCE(NULLIF(po.split_first_method, ''), 'CASH') = 'CASH' THEN COALESCE(po.split_cash_amount, 0) ELSE 0 END) +
          (CASE WHEN po.split_second_method = 'CASH' THEN COALESCE(po.split_second_amount, 0) ELSE 0 END)
        )
        WHEN po.payment_method = 'CREDIT' THEN COALESCE(po.amount_paid, 0)
        ELSE 0 END), 0) as cash_sales,
      COALESCE(SUM(CASE
        WHEN po.payment_method IN ('MOBILE MONEY', 'MOMO', 'CARD') THEN po.total_amount
        WHEN po.payment_method = 'SPLIT' THEN (
          (CASE WHEN COALESCE(NULLIF(po.split_first_method, ''), 'CASH') IN ('MOBILE MONEY', 'MOMO', 'CARD') THEN COALESCE(po.split_cash_amount, 0) ELSE 0 END) +
          (CASE WHEN po.split_second_method IN ('MOBILE MONEY', 'MOMO', 'CARD') THEN COALESCE(po.split_second_amount, 0) ELSE 0 END)
        )
        ELSE 0 END), 0) as momo_sales,
      COALESCE(SUM(CASE
        WHEN po.payment_method = 'CREDIT' THEN COALESCE(po.amount_paid, 0)
        WHEN po.payment_method IN ('COD', 'INVOICE') THEN 0
        WHEN po.payment_method = 'DISCOUNT' THEN po.total_amount
        WHEN po.payment_method = 'SPLIT' THEN (
          (CASE WHEN COALESCE(NULLIF(po.split_first_method, ''), 'CASH') NOT IN ('CREDIT', 'COD', 'INVOICE') THEN COALESCE(po.split_cash_amount, 0) ELSE 0 END) +
          (CASE WHEN po.split_second_method NOT IN ('CREDIT', 'COD', 'INVOICE') THEN COALESCE(po.split_second_amount, 0) ELSE 0 END)
        )
        ELSE po.total_amount
      END), 0) as total_income
    FROM pos_orders po
    WHERE po.order_date >= ? AND po.order_date <= ?${posFilter}
    GROUP BY po.cashier_id
  `;

  // ── 2. Transactions: expenses + manual income per cashier
  const txParams = cashier_id ? [startIso, endIso, cashier_id] : [startIso, endIso];
  const txFilter = cashier_id ? " AND tx.recorded_by = ?" : "";
  const txSql = `
    SELECT
      tx.recorded_by as cashier_id,
      COUNT(CASE WHEN tx.type = 'EXPENSE' THEN 1 END) as expense_count,
      COALESCE(SUM(CASE WHEN tx.type = 'EXPENSE' THEN tx.amount ELSE 0 END), 0) as total_expense,
      COALESCE(SUM(CASE WHEN tx.type = 'INCOME' AND tx.description NOT LIKE 'POS Sale%' AND tx.description NOT LIKE '%Opening Cash%' THEN tx.amount ELSE 0 END), 0) as manual_income
    FROM transactions tx
    WHERE tx.transaction_date >= ? AND tx.transaction_date <= ?${txFilter}
    GROUP BY tx.recorded_by
  `;

  // ── 3. Detail: all transactions in window for the transaction log
  const detailParams = cashier_id ? [startIso, endIso, cashier_id] : [startIso, endIso];
  const detailFilter = cashier_id ? " AND t.recorded_by = ?" : "";
  const detailSql = `
    SELECT
      t.id, t.transaction_date, t.amount, t.type, t.description, t.payment_status,
      CASE WHEN t.recorded_by = 9999 THEN 'System Technician' ELSE COALESCE(NULLIF(e.nickname,''), e.first_name || ' ' || e.last_name) END AS cashier_name,
      COALESCE(t.receipt_no, t.id) AS receipt_no
    FROM transactions t
    LEFT JOIN employees e ON t.recorded_by = e.id
    WHERE t.transaction_date >= ? AND t.transaction_date <= ?${detailFilter}
    ORDER BY t.transaction_date ASC, t.id ASC
  `;

  db.all(posSql, posParams, (err, posRows) => {
    if (err) return res.status(500).json({ error: err.message });
    db.all(txSql, txParams, (err2, txRows) => {
      if (err2) return res.status(500).json({ error: err2.message });
      db.all(detailSql, detailParams, (err3, detailRows) => {
        if (err3) return res.status(500).json({ error: err3.message });

        // Merge POS + transaction rows by cashier_id; resolve names from employees table
        db.all("SELECT id, first_name, last_name, nickname, role FROM employees", [], (err4, emps) => {
          const empMap = new Map((emps || []).map(e => [e.id, e]));
          const summaryMap = new Map();

          const getOrCreate = (cid) => {
            const key = String(cid);
            if (!summaryMap.has(key)) {
              const emp = empMap.get(Number(cid));
              let name = "System Technician";
              if (Number(cid) !== 9999) {
                name = (emp && (emp.nickname || `${emp.first_name || ""} ${emp.last_name || ""}`.trim())) || `Staff #${cid}`;
              }
              summaryMap.set(key, {
                recorded_by: cid,
                cashier_name: name,
                income_count: 0,
                expense_count: 0,
                total_income: 0,
                total_expense: 0,
                cash_sales: 0,
                momo_sales: 0,
                total_sales: 0
              });
            }
            return summaryMap.get(key);
          };

          (posRows || []).forEach(p => {
            if (p.cashier_id == null) return;
            const s = getOrCreate(p.cashier_id);
            s.income_count += Number(p.income_count || 0);
            s.total_income += Number(p.total_income || 0);
            s.cash_sales   += Number(p.cash_sales   || 0);
            s.momo_sales   += Number(p.momo_sales   || 0);
            s.total_sales  += Number(p.total_sales  || 0);
          });

          (txRows || []).forEach(t => {
            if (t.cashier_id == null) return;
            const s = getOrCreate(t.cashier_id);
            s.expense_count += Number(t.expense_count || 0);
            s.total_expense += Number(t.total_expense || 0);
            s.total_income  += Number(t.manual_income || 0);
          });

          const reports = Array.from(summaryMap.values())
            .sort((a, b) => b.total_income - a.total_income);

          res.json({ reports, transactions: detailRows || [] });
        });
      });
    });
  });
});

app.get("/api/reports/cashier-shifts", authenticateToken, (req, res) => {
  const { start_date, end_date, cashier_id } = req.query;
  if (!start_date || !end_date)
    return res.status(400).json({ error: "Start and end dates required" });

  const { startIso, endIso } = getUgandaDateRangeIso(start_date, end_date);

  let sql = `
        SELECT s.id as shift_id, s.open_time, s.close_time, s.status as shift_status,
               CASE WHEN s.opened_by = 9999 THEN 'System Technician' ELSE COALESCE(NULLIF(e.nickname,''), e.first_name || ' ' || e.last_name) END AS cashier_name,
               (SELECT COUNT(id) FROM pos_orders WHERE cashier_id = s.opened_by AND order_date >= s.open_time AND order_date <= COALESCE(s.close_time, CURRENT_TIMESTAMP)) as total_orders,
               (SELECT SUM(total_amount) FROM pos_orders WHERE cashier_id = s.opened_by AND order_date >= s.open_time AND order_date <= COALESCE(s.close_time, CURRENT_TIMESTAMP)) as total_revenue,
               (SELECT SUM(qty) FROM order_items oi JOIN pos_orders po ON oi.pos_order_id = po.id WHERE po.cashier_id = s.opened_by AND po.order_date >= s.open_time AND po.order_date <= COALESCE(s.close_time, CURRENT_TIMESTAMP)) as total_items_sold
        FROM shifts s
        LEFT JOIN employees e ON s.opened_by = e.id
        WHERE s.open_time >= ? AND s.open_time <= ?
    `;
  const params = [startIso, endIso];

  if (cashier_id) {
    sql += ` AND s.opened_by = ?`;
    params.push(cashier_id);
  }

  sql += ` ORDER BY s.open_time DESC`;

  db.all(sql, params, (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    res.json({ shifts: rows });
  });
});

app.get("/api/credits", authenticateToken, (req, res) => {
  db.all(
    `
        SELECT c.*, p.order_date
        FROM credit_records c
        LEFT JOIN pos_orders p ON c.pos_order_id = p.id
        ORDER BY c.created_at DESC
    `,
    [],
    (err, rows) => {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ credits: rows });
    },
  );
});

// Record a standalone credit payment (no new order)
app.post("/api/credits/pay", authenticateToken, (req, res) => {
  const { buyer_name, amount_paid, note } = req.body;
  if (!buyer_name || !amount_paid || Number(amount_paid) <= 0) {
    return res
      .status(400)
      .json({ error: "Buyer name and a valid payment amount are required." });
  }
  const paid = Number(amount_paid);

  // First check total outstanding balance for this buyer
  db.get(
    "SELECT SUM(balance) as total_balance FROM credit_records WHERE buyer_name = ?",
    [buyer_name],
    (err, row) => {
      if (err) return res.status(500).json({ error: err.message });
      const totalBalance = row ? Number(row.total_balance || 0) : 0;
      if (paid > totalBalance) {
        return res
          .status(400)
          .json({
            error: `Payment of UGX ${paid.toLocaleString()} exceeds outstanding balance of UGX ${totalBalance.toLocaleString()}.`,
          });
      }

      // Insert a payment record (negative balance entry) using pos_order_id = 0 as payment
      db.run(
        `INSERT INTO credit_records (buyer_name, pos_order_id, total_amount, amount_paid, balance, created_at)
                 VALUES (?, 0, 0, ?, ?, datetime('now'))`,
        [buyer_name, paid, -paid],
        function (err) {
          if (err) return res.status(500).json({ error: err.message });

          // Also log as INCOME in the transactions ledger
          const creditorName = String(buyer_name || "Creditor").trim();
          const cleanNote = note && String(note).trim() ? String(note).trim() : "";
          let description = `Credit payment: ${creditorName} paid`;
          if (cleanNote) {
            if (cleanNote.toLowerCase().includes(creditorName.toLowerCase()) && cleanNote.toLowerCase().includes("paid")) {
              description = `Credit payment: ${cleanNote}`;
            } else {
              description = `Credit payment: ${creditorName} paid - ${cleanNote}`;
            }
          }
          db.run(
            `INSERT INTO transactions (amount, type, description, recorded_by, transaction_date)
                         VALUES (?, 'INCOME', ?, ?, datetime('now'))`,
            [paid, description, req.user.id],
            (err2) => {
              if (err2)
                console.warn(
                  "[PAYMENT] Failed to log income transaction:",
                  err2.message,
                );
              emitAndBust("transactions", "finance_summary");
              emitAndBust("credits", "credits");
              res.json({
                success: true,
                message: `Payment of UGX ${paid.toLocaleString()} recorded for ${buyer_name}.`,
              });
            },
          );
        },
      );
    },
  );
});

// Delete an entire credit account (all credit records for a customer)
app.delete("/api/credits/account/:buyer_name", authenticateToken, (req, res) => {
  const buyer_name = decodeURIComponent(req.params.buyer_name || "").trim();
  if (!buyer_name) {
    return res.status(400).json({ error: "Buyer name is required." });
  }

  db.run("DELETE FROM credit_records WHERE buyer_name = ?", [buyer_name], function (err) {
    if (err) return res.status(500).json({ error: err.message });
    emitAndBust("credits", "credits");
    res.json({ success: true, message: `Credit account for "${buyer_name}" has been deleted.` });
  });
});

app.delete("/api/credits/account", authenticateToken, (req, res) => {
  const buyer_name = (req.body && req.body.buyer_name ? String(req.body.buyer_name) : "").trim();
  if (!buyer_name) {
    return res.status(400).json({ error: "Buyer name is required." });
  }

  db.run("DELETE FROM credit_records WHERE buyer_name = ?", [buyer_name], function (err) {
    if (err) return res.status(500).json({ error: err.message });
    emitAndBust("credits", "credits");
    res.json({ success: true, message: `Credit account for "${buyer_name}" has been deleted.` });
  });
});

// Delete an individual credit record by ID
app.delete("/api/credits/:id", authenticateToken, (req, res) => {
  const creditId = req.params.id;
  db.run("DELETE FROM credit_records WHERE id = ?", [creditId], function (err) {
    if (err) return res.status(500).json({ error: err.message });
    emitAndBust("credits", "credits");
    res.json({ success: true, message: "Credit record deleted." });
  });
});

app.get("/api/buyers", authenticateToken, (req, res) => {
  // Return one row per distinct credit client, with their latest phone number
  // and outstanding balance, so the POS can pre-fill phone and show debt context.
  db.all(
    `
        SELECT
          buyer_name                          AS name,
          MAX(buyer_phone)                    AS phone,
          COALESCE(SUM(balance), 0)           AS outstanding_balance
        FROM credit_records
        WHERE buyer_name IS NOT NULL AND buyer_name != ''
        GROUP BY buyer_name
        ORDER BY buyer_name ASC
    `,
    [],
    (err, rows) => {
      if (err) return res.status(500).json({ error: err.message });
      // Keep legacy `buyers` array for any older callers, plus new rich `clients` array
      res.json({
        buyers:  rows.map((r) => r.name),
        clients: rows.map((r) => ({
          name:    r.name,
          phone:   r.phone || "",
          balance: Math.round(r.outstanding_balance || 0),
        })),
      });
    },
  );
});

// 6. Schedules
app.get("/api/schedules", authenticateToken, (req, res) => {
  db.all(
    `
        SELECT s.id, e.first_name, e.last_name, e.role, s.shift_date, s.start_time, s.end_time 
        FROM schedules s
        JOIN employees e ON s.employee_id = e.id
        ORDER BY s.shift_date ASC
    `,
    [],
    (err, rows) => {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ schedules: rows });
    },
  );
});

app.post("/api/schedules", authenticateToken, (req, res) => {
  const { employee_id, shift_date, start_time, end_time } = req.body;
  db.run(
    "INSERT INTO schedules (employee_id, shift_date, start_time, end_time) VALUES (?, ?, ?, ?)",
    [employee_id, shift_date, start_time, end_time],
    function (err) {
      if (err) return res.status(500).json({ error: err.message });
      io.emit("db_updated", { module: "schedules" });
      res.json({ id: this.lastID, message: "Schedule saved" });
    },
  );
});

// 7. Global Settings (Branding & Identity)
// This endpoint is intentionally auth-optional for public kiosk display,
// but we use the JWT (if present) to determine which tenant's settings to return.
app.get("/api/settings/all", (req, res) => {
  const schema = getSchema();
  // If the current schema is 'public' it means this is the global tech/admin account.
  // Return empty branding — the global tech sees no company data.
  if (schema === "public") {
    // Try to decode token if present (optional auth) to detect the real tenant
    const authHeader = req.headers["authorization"];
    const token = authHeader && authHeader.split(" ")[1];
    if (token) {
      try {
        const decoded = require("jsonwebtoken").verify(token, JWT_SECRET);
        if (decoded.prefix && decoded.prefix !== "public") {
          // This is a company user — fall through to tenant DB lookup
          return db.all(
            "SELECT setting_key, setting_value FROM app_settings",
            [],
            (err, rows) => {
              if (err) return res.status(500).json({ error: err.message });
              const settings = {};
              rows.forEach((r) => (settings[r.setting_key] = r.setting_value));
              res.json(settings);
            },
          );
        }
      } catch (e) {}
    }
    // No valid company prefix — return blank branding for global tech
    return res.json({ _is_global_tech: true });
  }
  db.all(
    "SELECT setting_key, setting_value FROM app_settings",
    [],
    (err, rows) => {
      if (err) return res.status(500).json({ error: err.message });
      const settings = {};
      rows.forEach((r) => (settings[r.setting_key] = r.setting_value));
      res.json(settings);
    },
  );
});

app.get("/api/settings/logo", (req, res) => {
  // Global tech (no company prefix) must not see any company logo
  if (getSchema() === "public") return res.json({ logo: null });
  db.get(
    "SELECT setting_value FROM app_settings WHERE setting_key = 'company_logo'",
    [],
    (err, row) => {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ logo: row ? row.setting_value : null });
    },
  );
});

app.post("/api/settings/logo", authenticateToken, (req, res) => {
  if (
    req.user.role !== "CEO" &&
    req.user.role !== "HR" &&
    req.user.role !== "Admin"
  )
    return res.status(403).json({ error: "Forbidden" });
  const { logo_base64 } = req.body;

  db.run(
    `INSERT INTO app_settings (setting_key, setting_value) VALUES ('company_logo', ?) ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value`,
    [logo_base64],
    function (err) {
      if (err) return res.status(500).json({ error: err.message });
      emitAndBust("settings", "settings");
      res.json({ message: "Logo successfully updated" });
    },
  );
});

app.post("/api/settings/name", authenticateToken, (req, res) => {
  if (
    req.user.role !== "CEO" &&
    req.user.role !== "HR" &&
    req.user.role !== "Admin"
  )
    return res.status(403).json({ error: "Forbidden" });
  const { business_name } = req.body;

  db.run(
    `INSERT INTO app_settings (setting_key, setting_value) VALUES ('business_name', ?) ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value`,
    [business_name],
    function (err) {
      if (err) return res.status(500).json({ error: err.message });
      emitAndBust("settings", "settings");
      res.json({ message: "Business name successfully updated" });
    },
  );
});

app.post("/api/settings/details", authenticateToken, (req, res) => {
  if (
    req.user.role !== "CEO" &&
    req.user.role !== "HR" &&
    req.user.role !== "Admin"
  )
    return res.status(403).json({ error: "Forbidden" });
  const {
    business_name,
    business_location,
    business_contact,
    business_color,
    emp_prefix,
  } = req.body;

  db.serialize(() => {
    if (business_name) {
      db.run(
        `INSERT INTO app_settings (setting_key, setting_value) VALUES ('business_name', ?) ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value`,
        [business_name],
      );
    }
    db.run(
      `INSERT INTO app_settings (setting_key, setting_value) VALUES ('business_location', ?) ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value`,
      [business_location],
    );
    if (business_color) {
      db.run(
        `INSERT INTO app_settings (setting_key, setting_value) VALUES ('business_color', ?) ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value`,
        [business_color],
      );
    }
    if (emp_prefix) {
      db.run(
        `INSERT INTO app_settings (setting_key, setting_value) VALUES ('emp_prefix', ?) ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value`,
        [emp_prefix],
      );
      db.run(
        `INSERT INTO app_settings (setting_key, setting_value) VALUES ('company_prefix', ?) ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value`,
        [emp_prefix],
      );
    }
    db.run(
      `INSERT INTO app_settings (setting_key, setting_value) VALUES ('business_contact', ?) ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value`,
      [business_contact],
      function (err) {
        if (err) return res.status(500).json({ error: err.message });
        emitAndBust("settings", "settings");
        res.json({ message: "Settings saved" });
      },
    );
  });
});

// 8. Shifts & Credentials
app.get("/api/shifts/status", authenticateToken, (req, res) => {
  db.get("SELECT * FROM shifts ORDER BY id DESC LIMIT 1", [], (err, row) => {
    if (err) return res.status(500).json({ error: err.message });
    res.json(row || { status: "CLOSED" });
  });
});

app.post("/api/shifts/toggle", authenticateToken, (req, res) => {
  const isAuthorized = ["Security", "CEO", "HR"].includes(req.user.role);
  if (!isAuthorized) {
    return res
      .status(403)
      .json({
        error: `Permission Denied: ${req.user.role}s cannot manage shifts.`,
      });
  }

  const { action } = req.body;
  const user_id = req.user.id;

  if (action === "OPEN") {
    db.run(
      "INSERT INTO shifts (opened_by, status) VALUES (?, ?)",
      [user_id, "OPEN"],
      function (err) {
        if (err) return res.status(500).json({ error: err.message });
        // Reset all presence for a new shift
        db.run("UPDATE employees SET is_present = 0");
        io.emit("db_updated", { module: "shift" });
        res.json({
          message: "Operational Shift is now OPEN. Presence state reset.",
        });
      },
    );
  } else {
    db.run(
      "UPDATE shifts SET closed_by = ?, close_time = CURRENT_TIMESTAMP, status = 'CLOSED' WHERE status = 'OPEN'",
      [user_id],
      function (err) {
        if (err) return res.status(500).json({ error: err.message });
        io.emit("db_updated", { module: "shift" });
        res.json({
          message:
            "Operational Shift is now CLOSED. Attendance logs suspended.",
        });
      },
    );
  }
});

app.patch("/api/users/:id/credentials", authenticateToken, async (req, res) => {
  const _role = (req.user.role || "").toLowerCase();
  if (_role !== "ceo" && _role !== "hr" && _role !== "admin" && _role !== "tech" && _role !== "manager")
    return res.status(403).json({ error: "Forbidden" });
  const { id } = req.params;
  const { password, pin, role, username, nickname } = req.body;
  const newPass = (password || pin || "").toString().trim();

  try {
    const updates = [];
    const params = [];

    if (newPass.length > 0) {
      const hashedPassword = await bcrypt.hash(newPass, 10);
      updates.push("password = ?");
      params.push(hashedPassword);
    }

    if (role && role.trim().length > 0) {
      updates.push("role = ?");
      params.push(role.trim());
    }

    if (nickname !== undefined && nickname !== null) {
      updates.push("nickname = ?");
      params.push(nickname.trim() || null);
    }

    if (username && username.trim().length > 0) {
      // Check if username is already taken by a different employee
      const existing = await new Promise((resolve) => {
        db.get("SELECT id FROM employees WHERE LOWER(username) = LOWER(?) AND id != ?", [username.trim(), id], (err, row) => {
          resolve(row);
        });
      });
      if (!existing) {
        updates.push("username = ?");
        params.push(username.trim());
      }
    }

    if (updates.length === 0) {
      return res.json({ message: "No updates needed" });
    }

    params.push(id);
    const sql = `UPDATE employees SET ${updates.join(", ")} WHERE id = ?`;

    db.run(sql, params, function (err) {
      if (err) {
        console.error("Update Access Error:", err);
        return res.status(500).json({ error: err.message });
      }
      emitAndBust("employees", "employees");
      res.json({ message: "Credentials updated successfully" });
    });
  } catch (e) {
    console.error("Server Encryption Error:", e);
    res.status(500).json({ error: "Encryption failed" });
  }
});

// HR-only: Pause or restore access for an employee (toggle is_active)
app.patch("/api/users/:id/access", authenticateToken, (req, res) => {
  if (req.user.role !== "HR" && req.user.role !== "CEO") {
    return res
      .status(403)
      .json({
        error: "Forbidden: Only HR can pause or restore account access.",
      });
  }
  const { id } = req.params;
  const { is_active } = req.body; // 0 = paused, 1 = active
  if (typeof is_active === "undefined") {
    return res
      .status(400)
      .json({ error: "is_active field required (0 or 1)." });
  }
  db.run(
    "UPDATE employees SET is_active = ? WHERE id = ?",
    [is_active ? 1 : 0, id],
    function (err) {
      if (err) return res.status(500).json({ error: err.message });
      if (this.changes === 0)
        return res.status(404).json({ error: "Employee not found." });
      emitAndBust("employees", "employees");
      res.json({
        message: is_active
          ? "Account access restored."
          : "Account access paused.",
      });
    },
  );
});

app.post("/api/users/tech-reset", authenticateToken, async (req, res) => {
  // Only allow System Technician or CEO level access to force reset by username
  if (req.user.role !== "CEO")
    return res
      .status(403)
      .json({ error: "Forbidden: System Technician access required." });

  const { username, newPassword } = req.body;
  if (!username || !newPassword)
    return res
      .status(400)
      .json({ error: "Username and new password are required." });

  try {
    const hashedPassword = await bcrypt.hash(newPassword, 10);
    db.run(
      "UPDATE employees SET password = ? WHERE username = ?",
      [hashedPassword, username],
      function (err) {
        if (err) return res.status(500).json({ error: err.message });
        if (this.changes === 0)
          return res
            .status(404)
            .json({ error: `User '${username}' not found.` });

        emitAndBust("employees", "employees");
        res.json({ message: "Password reset successfully." });
      },
    );
  } catch (e) {
    console.error("Tech Reset Encryption Error:", e);
    res.status(500).json({ error: "Encryption failed" });
  }
});

// 9. System Settings & Business Config
app.get("/api/settings", authenticateToken, (req, res) => {
  const schema = getSchema();
  const cached = getCache(schema, "settings");
  if (cached) return res.json(cached);
  db.all("SELECT * FROM app_settings", [], (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    const settings = {};
    rows.forEach((r) => {
      try {
        settings[r.setting_key] = JSON.parse(r.setting_value);
      } catch (e) {
        settings[r.setting_key] = r.setting_value;
      }
    });
    const result = { settings };
    setCache(schema, "settings", result, 120); // 120s TTL â€” rarely changes
    res.json(result);
  });
});

app.post("/api/settings", authenticateToken, (req, res) => {
  const _role = (req.user.role || "").toLowerCase();
  if (_role !== "ceo" && _role !== "hr" && _role !== "admin" && _role !== "tech" && _role !== "manager")
    return res.status(401).json({ error: "Unauthorized" });
  const { key, data } = req.body;

  if (key === "business_modules" && req.user.name !== "System Technician") {
    return res
      .status(403)
      .json({
        error:
          "Access Denied: Only the System Technician can modify active business modules.",
      });
  }

  db.run(
    "INSERT OR REPLACE INTO app_settings (setting_key, setting_value) VALUES (?, ?)",
    [key, JSON.stringify(data)],
    function (err) {
      if (err) return res.status(500).json({ error: err.message });
      emitAndBust("settings", "settings"); // Broadcast settings update
      res.json({ message: "Setting saved" });
    },
  );
});

// 10. Financial Intelligence Engine
app.get("/api/finance/summary", authenticateToken, (req, res) => {
  const schema = getSchema();
  // All dates computed in EAT (East Africa Time = UTC+3) to match Uganda local time
  const EAT_OFFSET_MS = 3 * 60 * 60 * 1000;

  function toEAT(val) {
    if (!val) return "";
    const d =
      val instanceof Date ? val : new Date(String(val).replace(" ", "T"));
    if (isNaN(d.getTime())) return "";
    return new Date(d.getTime() + EAT_OFFSET_MS).toISOString().split("T")[0];
  }

  const today = toEAT(new Date().toISOString());
  const weekAgo = toEAT(
    new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString(),
  );
  const monthStart = today.substring(0, 7) + "-01";

  db.all(
    "SELECT id, amount, type, description, recorded_by, transaction_date, payment_status FROM transactions ORDER BY transaction_date DESC",
    [],
    (err, rows) => {
      if (err) return res.status(500).json({ error: err.message });

      let todayIncome = 0,
        todayExpense = 0;
      let weekIncome = 0,
        weekExpense = 0;
      let monthIncome = 0,
        monthExpense = 0;
      let totalIncome = 0,
        totalExpense = 0;

      // Group by daily flow for the last 7 days
      const daysMap = {};
      for (let i = 6; i >= 0; i--) {
        const dStr = toEAT(new Date(Date.now() - i * 24 * 60 * 60 * 1000).toISOString());
        daysMap[dStr] = { income: 0, expense: 0, profit: 0, date: dStr };
      }

      const recentTransactions = [];

      (rows || []).forEach((tx) => {
        const txDate = toEAT(tx.transaction_date);
        const amt = parseFloat(tx.amount) || 0;

        const isCreditSale = tx.type === "GOODS_ON_CREDIT" ||
          tx.payment_status === "UNPAID" ||
          (tx.description && tx.description.toUpperCase().includes("POS SALE (CREDIT") && !tx.description.toLowerCase().includes("deposit"));
        const isIncomePaid = (tx.type === "INCOME" || tx.type === "CASH_IN" || tx.type === "FLOAT_IN") &&
          tx.payment_status !== "PENDING" &&
          !isCreditSale;
        
        if (isIncomePaid) totalIncome += amt;
        else if (tx.type === "EXPENSE") totalExpense += amt;

        if (recentTransactions.length < 15) {
          recentTransactions.push({
            id: tx.id,
            amount: amt,
            type: tx.type,
            description: tx.description || (isIncomePaid ? 'Income' : 'Expense'),
            date: tx.transaction_date,
            isIncome: isIncomePaid
          });
        }

        if (txDate && daysMap[txDate]) {
          if (isIncomePaid) daysMap[txDate].income += amt;
          else if (tx.type === "EXPENSE") daysMap[txDate].expense += amt;
          daysMap[txDate].profit = daysMap[txDate].income - daysMap[txDate].expense;
        }

        if (!txDate) return;

        if (txDate === today) {
          if (isIncomePaid) todayIncome += amt;
          else if (tx.type === "EXPENSE") todayExpense += amt;
        }
        if (txDate >= weekAgo) {
          if (isIncomePaid) weekIncome += amt;
          else if (tx.type === "EXPENSE") weekExpense += amt;
        }
        if (txDate >= monthStart) {
          if (isIncomePaid) monthIncome += amt;
          else if (tx.type === "EXPENSE") monthExpense += amt;
        }
      });

      const dailyFlow = Object.values(daysMap);

      const result = {
        today: {
          income: todayIncome,
          expense: todayExpense,
          profit: todayIncome - todayExpense,
        },
        week: {
          income: weekIncome,
          expense: weekExpense,
          profit: weekIncome - weekExpense,
        },
        month: {
          income: monthIncome,
          expense: monthExpense,
          profit: monthIncome - monthExpense,
        },
        allTime: {
          income: totalIncome,
          expense: totalExpense,
          profit: totalIncome - totalExpense,
        },
        dailyFlow,
        recentTransactions,
        totalTransactions: rows ? rows.length : 0,
        asOf:
          new Date(Date.now() + EAT_OFFSET_MS)
            .toISOString()
            .replace("T", " ")
            .substring(0, 16) + " EAT"
      };
      res.json(result);
    },
  );
});

// 11. Employee Performance Notes
app.get("/api/notes/:empId", authenticateToken, (req, res) => {
  db.all(
    `SELECT n.*, e.first_name || ' ' || e.last_name as author_name 
            FROM employee_notes n 
            LEFT JOIN employees e ON n.created_by = e.id
            WHERE n.employee_id = ? ORDER BY n.created_at DESC`,
    [req.params.empId],
    (err, rows) => {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ notes: rows || [] });
    },
  );
});

app.post("/api/notes", authenticateToken, (req, res) => {
  const { employee_id, note_text, note_type } = req.body;
  if (!employee_id || !note_text)
    return res
      .status(400)
      .json({ error: "Employee ID and note text required" });

  db.run(
    "INSERT INTO employee_notes (employee_id, note_text, note_type, created_by) VALUES (?, ?, ?, ?)",
    [employee_id, note_text, note_type || "GENERAL", req.user.id],
    function (err) {
      if (err) return res.status(500).json({ error: err.message });
      io.emit("db_updated", { module: "notes" });
      res.json({ id: this.lastID, message: "Note saved" });
    },
  );
});

app.delete("/api/notes/:id", authenticateToken, (req, res) => {
  const _role = (req.user.role || "").toLowerCase();
  if (_role !== "ceo" && _role !== "hr" && _role !== "admin" && _role !== "tech" && _role !== "manager")
    return res.status(403).json({ error: "Forbidden" });
  db.run(
    "DELETE FROM employee_notes WHERE id = ?",
    [req.params.id],
    function (err) {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ message: "Note deleted" });
    },
  );
});

app.post("/api/employees/sick", authenticateToken, (req, res) => {
  const isStaffControl = ["CEO", "HR", "Supervisor", "Manager"].includes(
    req.user.role,
  );
  if (!isStaffControl)
    return res.status(403).json({ error: "Permission Denied." });

  const { employee_id, is_sick } = req.body;
  db.run(
    "UPDATE employees SET is_sick = ?, is_present = 0 WHERE id = ?",
    [is_sick ? 1 : 0, employee_id],
    function (err) {
      if (err) return res.status(500).json({ error: err.message });
      emitAndBust("employees", "employees");
      res.json({ message: `Health status updated for staff #${employee_id}` });
    },
  );
});

app.get("/api/attendance/summary", authenticateToken, (req, res) => {
  db.get(
    `SELECT 
        (SELECT COUNT(*) FROM employees WHERE is_active = 1) as total,
        (SELECT COUNT(*) FROM employees WHERE is_present = 1) as present,
        (SELECT COUNT(*) FROM employees WHERE is_sick = 1) as sick`,
    [],
    (err, row) => {
      if (err) return res.status(500).json({ error: err.message });
      res.json(row);
    },
  );
});

// 13. Intelligent Workforce Scheduler
app.post("/api/scheduler/auto-generate", authenticateToken, (req, res) => {
  const _role = (req.user.role || "").toLowerCase();
  if (_role !== "ceo" && _role !== "hr" && _role !== "admin" && _role !== "tech" && _role !== "manager")
    return res.status(403).json({ error: "HQ Only" });

  const { start_date, days_count, staff_per_shift = 2 } = req.body;

  db.all(
    "SELECT id FROM employees WHERE is_active = 1 AND is_sick = 0",
    [],
    (err, emps) => {
      if (err) return res.status(500).json({ error: err.message });

      const queries = [];
      const shifts = [
        { start: "08:00", end: "16:00" },
        { start: "16:00", end: "00:00" },
        { start: "00:00", end: "08:00" },
      ];

      let globalEmpIndex = 0; // rotate through employees across days
      for (let i = 0; i < days_count; i++) {
        const d = new Date(start_date);
        d.setDate(d.getDate() + i);
        const dateStr = d.toISOString().split("T")[0];

        // For each day, we fill as many shifts as we have workers for
        // or just fill shifts sequentially.
        // A simple rotation algorithm:
        for (let shift of shifts) {
          // Determine how many we assign to this shift
          // If we don't have enough total employees, we cap it
          let assigned = 0;
          for (let j = 0; j < staff_per_shift; j++) {
            if (emps.length === 0) break;
            queries.push([
              emps[globalEmpIndex % emps.length].id,
              dateStr,
              shift.start,
              shift.end,
            ]);
            globalEmpIndex++;
            assigned++;
          }
          // If we've exhausted employees such that assigning more would mean
          // people working double shifts on the same day, we stop filling shifts for today.
          // For simplicity, we just assign the staff_per_shift and rotate.
          // In a real system we'd ensure no overlap, but since we rotate modulo total emps,
          // if total emps < staff_per_shift, they get double shifts anyway.
          if (assigned < staff_per_shift) break;
        }
      }

      if (queries.length === 0) {
        return res.json({
          message: "No active, healthy employees to schedule.",
        });
      }

      // Batch insert (SQLite friendly)
      let processed = 0;
      let hadError = false;
      queries.forEach((q) => {
        db.run(
          "INSERT INTO schedules (employee_id, shift_date, start_time, end_time) VALUES (?, ?, ?, ?)",
          q,
          (err) => {
            if (err) {
              hadError = true;
              console.error("[Scheduler] Insert error:", err.message);
            }
            processed++;
            if (processed === queries.length) {
              io.emit("db_updated", { module: "schedules" });
              if (hadError) {
                res.json({
                  message: `Shifts generated with some errors. ${processed} slots attempted.`,
                });
              } else {
                res.json({
                  message: `Successfully generated ${queries.length} shift slots.`,
                });
              }
            }
          },
        );
      });
    },
  );
});

app.get("/api/expense-categories", authenticateToken, (req, res) => {
  db.all("SELECT * FROM expense_categories ORDER BY name", [], (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    res.json({ categories: rows || [] });
  });
});

app.post("/api/expense-categories", authenticateToken, (req, res) => {
  const _role = (req.user.role || "").toLowerCase();
  if (_role !== "ceo" && _role !== "hr" && _role !== "admin" && _role !== "tech" && _role !== "manager")
    return res.status(403).json({ error: "Forbidden" });
  const { name, budget_limit, color } = req.body;
  if (!name) return res.status(400).json({ error: "Category name required" });

  db.run(
    "INSERT INTO expense_categories (name, budget_limit, color) VALUES (?, ?, ?)",
    [name, budget_limit || 0, color || "#6366F1"],
    function (err) {
      if (err) {
        if ((err.message || "").includes("UNIQUE"))
          return res.status(400).json({ error: "Category already exists" });
        return res.status(500).json({ error: err.message });
      }
      res.json({ id: this.lastID, message: "Category created" });
    },
  );
});

app.delete("/api/expense-categories/:id", authenticateToken, (req, res) => {
  const _role = (req.user.role || "").toLowerCase();
  if (_role !== "ceo" && _role !== "hr" && _role !== "admin" && _role !== "tech" && _role !== "manager")
    return res.status(403).json({ error: "Forbidden" });
  db.run(
    "DELETE FROM expense_categories WHERE id = ?",
    [req.params.id],
    function (err) {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ message: "Category deleted" });
    },
  );
});

// 14. Low Stock Alerts — uses per-product threshold
app.get("/api/alerts/low-stock", authenticateToken, (req, res) => {
  db.all(
    `SELECT id, name, category, stock, low_stock_threshold, track_stock 
     FROM products 
     WHERE track_stock != 0 
     AND stock < COALESCE(low_stock_threshold, 10) 
     ORDER BY stock ASC`,
    [],
    (err, rows) => {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ alerts: rows || [] });
    },
  );
});

// 15. Hardware Radar (Device Tracking)
let _radarTimeoutRunning = false;
setInterval(() => {
  if (_radarTimeoutRunning) return; // Prevent overlapping runs if DB query is slow
  _radarTimeoutRunning = true;
  // Mark devices as OFFLINE if they haven't been seen in 120 seconds
  asyncLocalStorage.run("public", () => {
    db.run(
      `UPDATE devices SET status = 'OFFLINE' 
              WHERE status = 'ONLINE' AND last_seen < datetime('now', '-120 seconds')`,
      function (err) {
        _radarTimeoutRunning = false;
        // NOTE: must use regular function (not arrow) so 'this' refers to sqlite stmt context
        if (err) {
          return;
        }
        if (this.changes > 0) {
          io.emit("db_updated", { module: "devices" });
        }
      },
    );
  });
}, 30000);

app.post("/api/devices/ping", (req, res) => {
  const { device_id, device_name, device_type, company_schema, client_ip } =
    req.body;
  // Determine the best IP: X-Forwarded-For > X-Real-IP > req.ip > socket remoteAddress
  let ip =
    req.headers["x-forwarded-for"]?.split(",")[0].trim() ||
    req.headers["x-real-ip"] ||
    req.ip ||
    req.socket?.remoteAddress ||
    "0.0.0.0";
  // Strip IPv6 loopback prefix (::ffff:)
  ip = ip
    .replace(/^::ffff:/, "")
    .split(",")[0]
    .trim();
  // If still local loopback, use the client-reported IP if available
  if ((ip === "127.0.0.1" || ip === "::1" || ip === "0.0.0.0") && client_ip) ip = client_ip;
  const schema = (company_schema || "public").toLowerCase();
  asyncLocalStorage.run("public", () => {
    db.run(
      `INSERT INTO devices (device_id, device_name, device_type, ip_address, status, last_seen, company_schema) 
              VALUES (?, ?, ?, ?, 'ONLINE', datetime('now'), ?)
              ON CONFLICT(device_id) DO UPDATE SET 
              last_seen=datetime('now'), status='ONLINE', ip_address=?, company_schema=?`,
      [device_id, device_name, device_type, ip, schema, ip, schema],
      (err) => {
        if (err) return res.status(500).json({ error: err.message });
        io.emit("db_updated", { module: "devices" });
        res.json({ message: "Ping recorded" });
      },
    );
  });
});

app.get("/api/devices", authenticateToken, (req, res) => {
  // Only HR and CEO can access; filter strictly by the requester's company schema
  if (!["HR", "CEO"].includes(req.user.role)) {
    return res.status(403).json({ error: "Access denied. HR only." });
  }
  const userPrefix = req.user.prefix;
  const safeP = (userPrefix || "").toLowerCase();
  const companySchema = (!safeP || safeP === "public" || safeP === "demo") ? safeP || "public" : "t_" + safeP;
  asyncLocalStorage.run("public", () => {
    db.all(
      "SELECT * FROM devices WHERE company_schema = ? OR company_schema = ? ORDER BY last_seen DESC",
      [companySchema, safeP],
      (err, rows) => {
        if (err) return res.status(500).json({ error: err.message });
        res.json({ devices: rows });
      },
    );
  });
});

app.post("/api/devices/logout", authenticateToken, (req, res) => {
  if (!["HR", "CEO"].includes(req.user.role)) {
    return res.status(403).json({ error: "Access denied. HR only." });
  }
  const { device_id } = req.body;
  const userPrefix = req.user.prefix;
  const safeP2 = (userPrefix || "").toLowerCase();
  const companySchema = (!safeP2 || safeP2 === "public" || safeP2 === "demo") ? safeP2 || "public" : "t_" + safeP2;
  // Ensure device belongs to the same company before deleting
  asyncLocalStorage.run("public", () => {
    db.run(
      `DELETE FROM devices WHERE device_id = ? AND (company_schema = ? OR company_schema = ?)`,
      [device_id, companySchema, safeP2],
      function (err) {
        if (err) return res.status(500).json({ error: err.message });
        if (this.changes === 0)
          return res
            .status(404)
            .json({ error: "Device not found in your company." });
        io.emit("force_logout", { device_id });
        res.json({ message: "Device logged out successfully." });
      },
    );
  });
});

// 15b. Kiosk Terminal APIs (no user login required â€” device-based auth)
app.post("/api/kiosk/auth", (req, res) => {
  const { device_id, device_name, device_type } = req.body;
  if (!device_id) return res.status(400).json({ error: "Device ID required." });

  // Issue a service token for kiosk devices (limited scope, 24h expiry)
  const token = jwt.sign(
    {
      id: 0,
      role: "Kiosk",
      name: device_name || "Kiosk",
      permissions: {},
      device_id,
    },
    JWT_SECRET,
    { expiresIn: "24h" },
  );

  // Register/update device
  const ip = req.ip || req.headers["x-forwarded-for"] || "0.0.0.0";
  db.run(
    `INSERT INTO devices (device_id, device_name, device_type, ip_address, status, last_seen) 
            VALUES (?, ?, ?, ?, 'ONLINE', datetime('now'))
            ON CONFLICT(device_id) DO UPDATE SET 
            last_seen=datetime('now'), status='ONLINE', device_name=?, device_type=?, ip_address=?`,
    [
      device_id,
      device_name || "Kiosk",
      device_type || "Security Kiosk",
      ip,
      device_name,
      device_type,
      ip,
    ],
  );

  res.json({ token, message: "Kiosk authenticated", expires_in: "24h" });
});

app.post("/api/kiosk/scan", authenticateToken, (req, res) => {
  const { identifier, device_id } = req.body;
  if (!identifier)
    return res.status(400).json({ error: "Badge/code required." });

  db.get(
    "SELECT id, first_name, last_name, is_active, is_sick, is_present FROM employees WHERE id = ? OR employee_code = ?",
    [identifier, identifier],
    (err, emp) => {
      if (err) return res.status(500).json({ error: "Database error" });
      if (!emp)
        return res
          .status(404)
          .json({ error: "Employee not found. Badge not recognized." });
      if (emp.is_active === 0)
        return res
          .status(403)
          .json({ error: "ACCESS DENIED: This ID has been deactivated." });
      if (emp.is_sick)
        return res
          .status(403)
          .json({
            error: "ACCESS DENIED: Staff is registered as SICK/RECOVERING.",
          });

      const fullName = `${emp.first_name} ${emp.last_name}`;
      const localTime = new Date().toISOString();

      // Check shift status
      db.get(
        "SELECT status FROM shifts ORDER BY id DESC LIMIT 1",
        (err, shift) => {
          if (shift && shift.status === "CLOSED") {
            return res
              .status(403)
              .json({
                error: "Business is currently CLOSED. Open a shift first.",
              });
          }

          // Auto-detect: if present â†’ clock OUT, if absent â†’ clock IN
          if (emp.is_present === 1) {
            // CLOCK OUT
            db.run(
              "INSERT INTO attendance_logs (employee_id, scan_time, scan_type, status) VALUES (?, ?, ?, ?)",
              [emp.id, localTime, "OUT", "SUCCESS"],
              function (err) {
                if (err) return res.status(500).json({ error: err.message });
                db.run("UPDATE employees SET is_present = 0 WHERE id = ?", [
                  emp.id,
                ]);
                emitAndBust("attendance", "attendance");
                res.json({
                  message: `Hello Clocked OUT: ${fullName}`,
                  name: fullName,
                  action: "OUT",
                  device: device_id,
                  time: localTime,
                });
              },
            );
          } else {
            // CLOCK IN
            db.run(
              "INSERT INTO attendance_logs (employee_id, scan_time, scan_type, status) VALUES (?, ?, ?, ?)",
              [emp.id, localTime, "IN", "SUCCESS"],
              function (err) {
                if (err) return res.status(500).json({ error: err.message });
                db.run("UPDATE employees SET is_present = 1 WHERE id = ?", [
                  emp.id,
                ]);
                emitAndBust("attendance", "attendance");
                res.json({
                  message: `[OK] Clocked IN: ${fullName}`,
                  name: fullName,
                  action: "IN",
                  device: device_id,
                  time: localTime,
                });
              },
            );
          }
        },
      );
    },
  );
});

// Server discovery endpoint â€” devices on same network can find the server
app.get("/api/discover", (req, res) => {
  res.json({
    service: "Jomish Business Suite",
    version: "2.0",
    kiosk_url: "/kiosk.html",
    login_url: "/login.html",
    api_base: "/api",
    hostname: os.hostname(),
    ip: getLocalIP(),
    port: PORT,
  });
});

function getLocalIP() {
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name]) {
      if (net.family === "IPv4" && !net.internal) return net.address;
    }
  }
  return "127.0.0.1";
}

// 16. Calendar Events
app.get("/api/calendar/events", authenticateToken, (req, res) => {
  const { month, year } = req.query;
  let sql =
    "SELECT * FROM calendar_events ORDER BY event_date ASC, start_time ASC";
  let params = [];
  if (month && year) {
    const monthStr = String(month).padStart(2, "0");
    sql =
      "SELECT * FROM calendar_events WHERE event_date LIKE ? ORDER BY event_date ASC, start_time ASC";
    params = [`${year}-${monthStr}%`];
  }
  db.all(sql, params, (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    res.json({ events: rows || [] });
  });
});

app.post("/api/calendar/events", authenticateToken, (req, res) => {
  const {
    title,
    description,
    event_date,
    start_time,
    end_time,
    event_type,
    color,
  } = req.body;
  if (!title || !event_date)
    return res.status(400).json({ error: "Title and date required" });
  db.run(
    "INSERT INTO calendar_events (title, description, event_date, start_time, end_time, event_type, color, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    [
      title,
      description || "",
      event_date,
      start_time || "",
      end_time || "",
      event_type || "Meeting",
      color || "#4F46E5",
      req.user.id,
    ],
    function (err) {
      if (err) return res.status(500).json({ error: err.message });
      io.emit("db_updated", { module: "calendar" });
      res.json({ id: this.lastID, message: "Event created" });
    },
  );
});

app.put("/api/calendar/events/:id", authenticateToken, (req, res) => {
  const {
    title,
    description,
    event_date,
    start_time,
    end_time,
    event_type,
    color,
  } = req.body;
  db.run(
    "UPDATE calendar_events SET title=?, description=?, event_date=?, start_time=?, end_time=?, event_type=?, color=? WHERE id=?",
    [
      title,
      description,
      event_date,
      start_time,
      end_time,
      event_type,
      color,
      req.params.id,
    ],
    function (err) {
      if (err) return res.status(500).json({ error: err.message });
      io.emit("db_updated", { module: "calendar" });
      res.json({ message: "Event updated" });
    },
  );
});

app.delete("/api/calendar/events/:id", authenticateToken, (req, res) => {
  db.run(
    "DELETE FROM calendar_events WHERE id = ?",
    [req.params.id],
    function (err) {
      if (err) return res.status(500).json({ error: err.message });
      io.emit("db_updated", { module: "calendar" });
      res.json({ success: true });
    },
  );
});

app.post("/api/calendar/events/:id/minutes", authenticateToken, (req, res) => {
  const { minutes } = req.body;
  db.run(
    "UPDATE calendar_events SET minutes = ? WHERE id = ?",
    [minutes, req.params.id],
    function (err) {
      if (err) return res.status(500).json({ error: err.message });
      io.emit("db_updated", { module: "calendar" });
      res.json({ success: true });
    },
  );
});

// 17. Email Inbox (Gmail IMAP & SMTP)
let imapSimple, mailSimpleParser, nodemailer;
try {
  imapSimple = require("imap-simple");
  mailSimpleParser = require("mailparser").simpleParser;
  nodemailer = require("nodemailer");
  console.log(
    "[EMAIL] [OK] All email packages loaded (imap-simple, mailparser, nodemailer).",
  );
} catch (e) {
}

// Helper: Get email config from DB (promisified)
function getEmailConfig() {
  return new Promise((resolve, reject) => {
    db.get(
      `SELECT setting_value FROM app_settings WHERE setting_key = 'EMAIL_CONFIG'`,
      (err, row) => {
        if (err)
          return reject(
            new Error("Database error reading email config: " + err.message),
          );
        if (!row)
          return reject(
            new Error(
              "Email not configured. Go to Secretary Hub â†’ Email Inbox â†’ [CONFIG] Config to set up your Gmail credentials.",
            ),
          );
        let cfg;
        try {
          cfg = JSON.parse(row.setting_value);
        } catch (e) {
          return reject(
            new Error(
              "Email config is corrupted. Please re-enter your Gmail credentials.",
            ),
          );
        }
        if (!cfg.email)
          return reject(
            new Error(
              "Gmail address is missing from config. Please update your email settings.",
            ),
          );
        if (!cfg.app_password)
          return reject(
            new Error(
              "Gmail App Password is missing. Please update your email settings.",
            ),
          );
        resolve(cfg);
      },
    );
  });
}

async function fetchGmailInbox() {
  if (!imapSimple || !mailSimpleParser) {
    throw new Error(
      "Email packages not installed on server. Run: npm install imap-simple mailparser nodemailer",
    );
  }

  const cfg = await getEmailConfig(); // Throws if not configured

  let connection;
  try {
    connection = await imapSimple.connect({
      imap: {
        user: cfg.email,
        password: cfg.app_password,
        host: "imap.gmail.com",
        port: 993,
        tls: true,
        authTimeout: 20000,
        tlsOptions: { rejectUnauthorized: false },
      },
    });
  } catch (connErr) {
    const msg = connErr.message || String(connErr);
    if (
      msg.includes("Invalid credentials") ||
      msg.includes("AUTHENTICATIONFAILED")
    ) {
      throw new Error(
        "Gmail authentication failed. Your App Password may be incorrect or expired. Go to https://myaccount.google.com/apppasswords to generate a new one.",
      );
    }
    if (
      msg.includes("ETIMEDOUT") ||
      msg.includes("ENOTFOUND") ||
      msg.includes("ECONNREFUSED")
    ) {
      throw new Error(
        "Cannot reach Gmail servers. Check your internet connection.",
      );
    }
    throw new Error("IMAP connection failed: " + msg);
  }

  try {
    await connection.openBox("INBOX");

    // Strategy 1: Fetch only emails from the last 30 days to avoid downloading entire inbox
    const sinceDate = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    let results = [];
    try {
      results = await connection.search([["SINCE", sinceDate]], {
        bodies: ["HEADER", ""],
        markSeen: false,
        struct: true,
      });
    } catch (searchErr) {
      // Fallback: fetch ALL but limit to last 50
      console.warn(
        "[EMAIL] SINCE search failed, falling back to ALL (limited):",
        searchErr.message,
      );
      const allResults = await connection.search(["ALL"], {
        bodies: ["HEADER", ""],
        markSeen: false,
        struct: true,
      });
      results = allResults.slice(-50);
    }

    // Cap at 50 most recent
    const latest = results.slice(-50);
    const totalInbox = results.length;
    let newlySaved = 0;
    let totalProcessed = 0;

    for (const item of latest) {
      const uid = item.attributes.uid.toString();
      const all = item.parts.find((p) => p.which === "");
      if (!all) continue;
      try {
        const parsed = await mailSimpleParser(all.body);
        const fromAddr = parsed.from?.value?.[0]?.address || "unknown";
        const fromName = parsed.from?.value?.[0]?.name || fromAddr;
        const subject = parsed.subject || "(No Subject)";
        const bodyPreview = (
          parsed.text ||
          parsed.html?.replace(/<[^>]*>/g, "") ||
          ""
        ).substring(0, 1000);
        const receivedAt = parsed.date
          ? parsed.date.toISOString()
          : new Date().toISOString();

        await new Promise((resolve) => {
          db.run(
            "INSERT OR IGNORE INTO email_messages (message_uid, from_address, from_name, subject, body_preview, received_at) VALUES (?, ?, ?, ?, ?, ?)",
            [uid, fromAddr, fromName, subject, bodyPreview, receivedAt],
            function (err) {
              if (!err && this.changes > 0) newlySaved++;
              totalProcessed++;
              resolve();
            },
          );
        });
      } catch (pe) {
        console.error("[EMAIL] Parse error for UID", uid, ":", pe.message);
      }
    }

    connection.end();
    if (newlySaved > 0) {
      console.log(
        `[EMAIL] [OK] Sync complete: ${newlySaved} new emails saved, ${totalProcessed} processed.`,
      );
      io.emit("db_updated", { module: "emails", count: newlySaved });
    }

    return { success: true, newEmails: newlySaved, totalProcessed, totalInbox };
  } catch (fetchErr) {
    try {
      connection.end();
    } catch (e) {}
    throw new Error("Failed to read inbox: " + fetchErr.message);
  }
}

// Background Polling (silent — errors are logged, not thrown)
let _emailPollRunning = false;
setInterval(async () => {
  if (_emailPollRunning) return; // Prevent overlapping runs
  _emailPollRunning = true;
  try {
    await fetchGmailInbox();
  } catch (e) {
    // Only log config errors once, not every 30s
    if (
      !e.message.includes("not configured") &&
      !e.message.includes("missing")
    ) {
      console.error("[EMAIL BG]", e.message);
    }
  } finally {
    _emailPollRunning = false;
  }
}, 60 * 1000); // Poll every 60 seconds

app.get("/api/emails", authenticateToken, (req, res) => {
  db.all(
    "SELECT * FROM email_messages ORDER BY received_at DESC LIMIT 100",
    [],
    (err, rows) => {
      if (err) return res.status(500).json({ error: err.message });
      const unread = (rows || []).filter((r) => !r.is_read).length;
      res.json({ emails: rows || [], unread_count: unread });
    },
  );
});

app.post("/api/emails/fetch", authenticateToken, async (req, res) => {
  if (!imapSimple)
    return res
      .status(500)
      .json({ error: "Email packages not installed on server." });
  try {
    const result = await fetchGmailInbox();
    res.json({
      message:
        result.newEmails > 0
          ? `[OK] Synced! ${result.newEmails} new email(s) received.`
          : `[OK] Inbox is up to date. No new emails.`,
      newEmails: result.newEmails,
      totalProcessed: result.totalProcessed,
    });
  } catch (err) {
    console.error("[EMAIL FETCH ERROR]", err.message);
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/emails/send", authenticateToken, async (req, res) => {
  const allowedSend = ["CEO", "HR", "Receptionist"];
  if (!allowedSend.includes(req.user.role))
    return res
      .status(403)
      .json({
        error: `Permission denied. Only ${allowedSend.join(", ")} roles can send emails.`,
      });

  const { to, subject, body } = req.body;
  if (!to || !subject || !body)
    return res
      .status(400)
      .json({
        error: "Recipient, subject, and message body are all required.",
      });

  try {
    const cfg = await getEmailConfig();

    if (cfg.resend_api_key) {
      const response = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${cfg.resend_api_key}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          from: cfg.email,
          to: to,
          subject: subject,
          text: body,
        }),
      });

      const data = await response.json();
      if (!response.ok) throw new Error(data.message || "Resend API Error");

      res.json({ message: `Email sent successfully to ${to}`, info: data });
    } else {
      const transporter = nodemailer.createTransport({
        host: "smtp.gmail.com",
        port: 587,
        secure: false,
        requireTLS: true,
        auth: { user: cfg.email, pass: cfg.app_password },
      });

      const mailOptions = {
        from: `"${cfg.email}" <${cfg.email}>`,
        to,
        subject,
        text: body,
      };
      const info = await transporter.sendMail(mailOptions);
      res.json({ message: `Email sent successfully to ${to}`, info });
    }
  } catch (err) {
    const msg = err.message || String(err);
    console.error("[EMAIL SEND ERROR]", msg);
    if (msg.includes("Invalid login") || msg.includes("auth")) {
      return res
        .status(500)
        .json({
          error:
            "Gmail authentication failed. Your App Password may be wrong or expired. Re-enter it in [CONFIG] Config.",
        });
    }
    res.status(500).json({ error: "Failed to send email: " + msg });
  }
});

app.post("/api/emails/blast", authenticateToken, async (req, res) => {
  const allowedBlast = ["CEO", "HR", "Receptionist"];
  if (!allowedBlast.includes(req.user.role))
    return res.status(403).json({ error: "Forbidden" });
  const { subject, body } = req.body;
  if (!subject || !body)
    return res
      .status(400)
      .json({ error: "Subject and message are required for the blast." });

  try {
    // 1. Fetch all active emails
    const employees = await new Promise((resolve, reject) => {
      db.all(
        'SELECT email FROM employees WHERE is_active = 1 AND email IS NOT NULL AND email != ""',
        [],
        (err, rows) => {
          if (err) return reject(err);
          resolve(rows || []);
        },
      );
    });
    if (employees.length === 0)
      return res
        .status(400)
        .json({ error: "No active staff emails found in HR records." });

    const recipientList = employees.map((e) => e.email).join(", ");

    // 2. Get config and send
    const cfg = await getEmailConfig();

    if (cfg.resend_api_key) {
      // Resend API only allows up to 50 recipients per request usually, but we can send as an array.
      // Bcc is supported by passing an array to the 'bcc' field.
      const response = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${cfg.resend_api_key}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          from: cfg.email,
          to: cfg.email, // Send to self
          bcc: employees.map((e) => e.email), // Array of emails for Resend BCC
          subject: `[NOTICE] [STAFF BLAST] ${subject}`,
          text: body,
        }),
      });

      const data = await response.json();
      if (!response.ok) throw new Error(data.message || "Resend API Error");

      console.log(
        `[EMAIL] [OK] Blast sent via Resend to ${employees.length} staff`,
      );
      res.json({
        message: `Blast sent successfully to ${employees.length} workers!`,
        info: data,
      });
    } else {
      const transporter = nodemailer.createTransport({
        host: "smtp.gmail.com",
        port: 587,
        secure: false,
        requireTLS: true,
        auth: { user: cfg.email, pass: cfg.app_password },
      });

      const mailOptions = {
        from: cfg.email,
        to: cfg.email,
        bcc: recipientList,
        subject: `[NOTICE] [STAFF BLAST] ${subject}`,
        text: body,
      };

      const info = await transporter.sendMail(mailOptions);
      console.log(
        `[EMAIL] [OK] Blast sent via SMTP to ${employees.length} staff`,
      );
      res.json({
        message: `Blast sent successfully to ${employees.length} workers!`,
        info,
      });
    }
  } catch (err) {
    const msg = err.message || String(err);
    console.error("[EMAIL BLAST ERROR]", msg);
    res.status(500).json({ error: "Blast failed: " + msg });
  }
});

app.patch("/api/emails/:id/read", authenticateToken, (req, res) => {
  db.run(
    "UPDATE email_messages SET is_read = 1 WHERE id = ?",
    [req.params.id],
    function (err) {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ message: "Marked as read" });
    },
  );
});

app.post("/api/settings/email", authenticateToken, (req, res) => {
  const allowedRoles = ["CEO", "HR", "Receptionist"];
  if (!allowedRoles.includes(req.user.role))
    return res.status(403).json({ error: "Forbidden" });
  const { email, app_password, resend_api_key } = req.body;

  db.get(
    `SELECT setting_value FROM app_settings WHERE setting_key = 'EMAIL_CONFIG'`,
    (err, row) => {
      let finalEmail = email;
      let finalPwd = app_password;
      let finalResend = resend_api_key;

      if (row) {
        try {
          const old = JSON.parse(row.setting_value);
          if (!finalPwd) finalPwd = old.app_password;
          if (!finalResend) finalResend = old.resend_api_key;
        } catch (e) {}
      }

      if (!finalEmail || (!finalPwd && !finalResend)) {
        return res
          .status(400)
          .json({
            error: "Email and App Password (or Resend Key) are required.",
          });
      }

      db.run(
        `INSERT INTO app_settings (setting_key, setting_value) VALUES ('EMAIL_CONFIG', ?) ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value`,
        [
          JSON.stringify({
            email: finalEmail,
            app_password: finalPwd,
            resend_api_key: finalResend,
          }),
        ],
        function (err) {
          if (err) return res.status(500).json({ error: err.message });
          res.json({ message: "Email configuration successfully updated." });
        },
      );
    },
  );
});

app.get("/api/settings/email", authenticateToken, (req, res) => {
  db.get(
    `SELECT setting_value FROM app_settings WHERE setting_key = 'EMAIL_CONFIG'`,
    (err, row) => {
      if (err) return res.status(500).json({ error: err.message });
      if (!row) return res.json({ configured: false });
      try {
        const c = JSON.parse(row.setting_value);
        res.json({
          configured: true,
          email: c.email,
          has_password: !!c.app_password,
        });
      } catch (e) {
        res.json({ configured: false });
      }
    },
  );
});

// 18. Internal Messaging (Secretary â†” Staff Communication)
app.get("/api/messages", authenticateToken, (req, res) => {
  const userId = req.user.id;
  db.all(
    `SELECT m.*, 
            sf.first_name as from_first, sf.last_name as from_last, sf.role as from_role, sf.email as from_email,
            st.first_name as to_first, st.last_name as to_last, st.role as to_role, st.email as to_email
            FROM internal_messages m
            LEFT JOIN employees sf ON m.from_id = sf.id
            LEFT JOIN employees st ON m.to_id = st.id
            WHERE m.to_id = ? OR m.from_id = ?
            ORDER BY m.created_at DESC LIMIT 100`,
    [userId, userId],
    (err, rows) => {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ messages: rows || [] });
    },
  );
});

app.post("/api/messages", authenticateToken, (req, res) => {
  const { to_id, subject, content } = req.body;
  if (!to_id || !content)
    return res.status(400).json({ error: "Recipient and message required" });
  db.run(
    "INSERT INTO internal_messages (from_id, to_id, subject, content) VALUES (?, ?, ?, ?)",
    [req.user.id, to_id, subject || "", content],
    function (err) {
      if (err) return res.status(500).json({ error: err.message });
      io.emit("db_updated", { module: "messages" });
      io.emit("new_message", { to_id: parseInt(to_id), from: req.user.name });
      res.json({ id: this.lastID, message: "Message sent" });
    },
  );
});

app.patch("/api/messages/:id/read", authenticateToken, (req, res) => {
  db.run(
    "UPDATE internal_messages SET is_read = 1 WHERE id = ? AND to_id = ?",
    [req.params.id, req.user.id],
    function (err) {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ message: "Marked as read" });
    },
  );
});

app.get("/api/messages/unread", authenticateToken, (req, res) => {
  db.get(
    "SELECT COUNT(*) as count FROM internal_messages WHERE to_id = ? AND is_read = 0",
    [req.user.id],
    (err, row) => {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ unread: row ? row.count : 0 });
    },
  );
});

// ===== SYSTEM META (version, backup tracking, data loss warnings) =====
// system_meta table is created as part of the DB schema in database.js
db.run(
  `INSERT OR IGNORE INTO system_meta (key, value) VALUES ('version', '1.0 Genesis')`,
);
db.run(
  `INSERT OR IGNORE INTO system_meta (key, value) VALUES ('installed_at', ?)`,
  [new Date().toISOString()],
);

app.get("/api/system-meta/:key", authenticateToken, (req, res) => {
  db.get(
    "SELECT * FROM system_meta WHERE key = ?",
    [req.params.key],
    (err, row) => {
      if (err) return res.status(500).json({ error: err.message });
      if (!row) return res.status(404).json({ error: "Not found" });
      res.json(row);
    },
  );
});

app.delete("/api/system-meta/:key", authenticateToken, (req, res) => {
  db.run(
    "DELETE FROM system_meta WHERE key = ?",
    [req.params.key],
    function (err) {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ deleted: this.changes });
    },
  );
});

app.get("/api/system-meta", authenticateToken, (req, res) => {
  db.all("SELECT * FROM system_meta ORDER BY key", [], (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    res.json(rows || []);
  });
});

// ===== SMART SHIFT ASSIGNMENT SYSTEM =====

// GET  /api/shift-assignments?from=YYYY-MM-DD&to=YYYY-MM-DD
app.get("/api/shift-assignments", authenticateToken, (req, res) => {
  const { from, to } = req.query;
  let sql = `
        SELECT sa.id, sa.employee_id, sa.shift_date, sa.slot, sa.start_time, sa.end_time, sa.assigned_by,
               e.first_name, e.last_name, e.role
        FROM shift_assignments sa
        JOIN employees e ON sa.employee_id = e.id
    `;
  const params = [];
  if (from && to) {
    sql += " WHERE sa.shift_date BETWEEN ? AND ?";
    params.push(from, to);
  } else if (from) {
    sql += " WHERE sa.shift_date >= ?";
    params.push(from);
  }
  sql += " ORDER BY sa.shift_date ASC, sa.slot ASC, e.last_name ASC";
  db.all(sql, params, (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    res.json({ assignments: rows || [] });
  });
});

// POST /api/shift-assignments  â€” manually assign one shift (HR/CEO/Supervisor)
app.post("/api/shift-assignments", authenticateToken, (req, res) => {
  const allowed = ["CEO", "HR", "Supervisor"];
  if (!allowed.includes(req.user.role))
    return res.status(403).json({ error: "Permission denied." });
  const { employee_id, shift_date, slot, start_time, end_time } = req.body;
  if (!employee_id || !shift_date || !slot || !start_time || !end_time) {
    return res
      .status(400)
      .json({
        error:
          "employee_id, shift_date, slot, start_time, end_time are required.",
      });
  }
  db.run(
    `INSERT INTO shift_assignments (employee_id, shift_date, slot, start_time, end_time, assigned_by) VALUES (?, ?, ?, ?, ?, ?)`,
    [employee_id, shift_date, slot, start_time, end_time, req.user.id],
    function (err) {
      if (err) return res.status(500).json({ error: err.message });
      io.emit("db_updated", { module: "shift_assignments" });
      res.json({ id: this.lastID, message: "Shift assigned." });
    },
  );
});

// PATCH /api/shift-assignments/:id  â€” move/edit one assignment (HR/CEO/Supervisor)
app.patch("/api/shift-assignments/:id", authenticateToken, (req, res) => {
  const allowed = ["CEO", "HR", "Supervisor"];
  if (!allowed.includes(req.user.role))
    return res.status(403).json({ error: "Permission denied." });
  const { employee_id, shift_date, slot, start_time, end_time } = req.body;
  db.run(
    `UPDATE shift_assignments SET employee_id=?, shift_date=?, slot=?, start_time=?, end_time=?, assigned_by=? WHERE id=?`,
    [
      employee_id,
      shift_date,
      slot,
      start_time,
      end_time,
      req.user.id,
      req.params.id,
    ],
    function (err) {
      if (err) return res.status(500).json({ error: err.message });
      if (this.changes === 0)
        return res.status(404).json({ error: "Assignment not found." });
      io.emit("db_updated", { module: "shift_assignments" });
      res.json({ message: "Assignment updated." });
    },
  );
});

// DELETE /api/shift-assignments/:id  â€” remove one assignment (HR/CEO only)
app.delete("/api/shift-assignments/:id", authenticateToken, (req, res) => {
  if (!["CEO", "HR"].includes(req.user.role))
    return res.status(403).json({ error: "Permission denied." });
  db.run(
    "DELETE FROM shift_assignments WHERE id = ?",
    [req.params.id],
    function (err) {
      if (err) return res.status(500).json({ error: err.message });
      io.emit("db_updated", { module: "shift_assignments" });
      res.json({ message: "Assignment removed." });
    },
  );
});

// DELETE /api/shift-assignments/week/:weekStart â€” clear all assignments for a week (HR/CEO only)
app.delete(
  "/api/shift-assignments/week/:weekStart",
  authenticateToken,
  (req, res) => {
    if (!["CEO", "HR"].includes(req.user.role))
      return res.status(403).json({ error: "Permission denied." });
    // weekStart = Monday date string. Compute the 7 dates.
    const start = new Date(req.params.weekStart);
    const end = new Date(start);
    end.setDate(end.getDate() + 6);
    const from = start.toISOString().split("T")[0];
    const to = end.toISOString().split("T")[0];
    db.run(
      "DELETE FROM shift_assignments WHERE shift_date BETWEEN ? AND ?",
      [from, to],
      function (err) {
        if (err) return res.status(500).json({ error: err.message });
        io.emit("db_updated", { module: "shift_assignments" });
        res.json({
          message: `Cleared ${this.changes} assignments for ${from} â€“ ${to}.`,
        });
      },
    );
  },
);

// GET /api/scheduler/coverage?from=YYYY-MM-DD&to=YYYY-MM-DD  â€” staffing gap report
app.get("/api/scheduler/coverage", authenticateToken, (req, res) => {
  if (!["CEO", "HR", "Supervisor"].includes(req.user.role))
    return res.status(403).json({ error: "Forbidden" });
  const { from, to } = req.query;
  if (!from || !to)
    return res.status(400).json({ error: "from and to required." });

  db.get(
    "SELECT setting_value FROM app_settings WHERE setting_key = ?",
    ["BUSINESS_BLUEPRINT"],
    (err, row) => {
      const blueprint = row
        ? (() => {
            try {
              return JSON.parse(row.setting_value);
            } catch (e) {
              return null;
            }
          })()
        : null;
      db.all(
        `
            SELECT sa.shift_date, sa.slot, e.role, COUNT(*) as filled
            FROM shift_assignments sa JOIN employees e ON sa.employee_id = e.id
            WHERE sa.shift_date BETWEEN ? AND ?
            GROUP BY sa.shift_date, sa.slot, e.role
        `,
        [from, to],
        (err2, rows) => {
          if (err2) return res.status(500).json({ error: err2.message });
          res.json({ coverage: rows, blueprint });
        },
      );
    },
  );
});

// POST /api/scheduler/smart-generate  â€” intelligent workforce scheduler
app.post("/api/scheduler/smart-generate", authenticateToken, (req, res) => {
  if (!["CEO", "HR"].includes(req.user.role))
    return res.status(403).json({ error: "HQ Only." });
  const { week_start, clear_existing = true } = req.body;
  if (!week_start)
    return res.status(400).json({ error: "week_start (YYYY-MM-DD) required." });

  // --- 1. Load Business Blueprint ---
  db.get(
    "SELECT setting_value FROM app_settings WHERE setting_key = ?",
    ["BUSINESS_BLUEPRINT"],
    (bpErr, bpRow) => {
      const blueprint = bpRow
        ? (() => {
            try {
              return JSON.parse(bpRow.setting_value);
            } catch (e) {
              return null;
            }
          })()
        : null;

      // Blueprint defaults if not configured
      const opDays = blueprint?.days || [
        "Mon",
        "Tue",
        "Wed",
        "Thu",
        "Fri",
        "Sat",
      ];
      const openTime = blueprint?.openingTime || "08:00";
      const hoursPerSh = parseInt(blueprint?.hoursPerShift || 8, 10);
      const staffingReq = blueprint?.staffing || {}; // { roleName: requiredPerShift }

      // Derive shift slots from openingTime + hoursPerShift
      // e.g. 08:00 + 8h = 08:00â€“16:00 / 16:00â€“00:00 / 00:00â€“08:00
      const toMinutes = (t) => {
        const [h, m] = t.split(":").map(Number);
        return h * 60 + m;
      };
      const toTime = (mins) => {
        const h = Math.floor((((mins % 1440) + 1440) % 1440) / 60);
        const m = (((mins % 1440) + 1440) % 1440) % 60;
        return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
      };
      const slotNames = ["morning", "afternoon", "night"];
      const startMins = toMinutes(openTime);
      const slots = slotNames.map((name, i) => ({
        name,
        start: toTime(startMins + i * hoursPerSh * 60),
        end: toTime(startMins + (i + 1) * hoursPerSh * 60),
      }));

      const dayMap = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 0 };
      const opDayNums = new Set(opDays.map((d) => dayMap[d]));

      // Build the 7 dates of the week
      const weekDates = [];
      const ws = new Date(week_start);
      for (let i = 0; i < 7; i++) {
        const d = new Date(ws);
        d.setDate(ws.getDate() + i);
        const dayNum = d.getDay();
        if (opDayNums.has(dayNum))
          weekDates.push(d.toISOString().split("T")[0]);
      }

      if (weekDates.length === 0) {
        return res.json({
          message: "No operational days in this week per Business Blueprint.",
          generated: 0,
        });
      }

      // --- 2. Load employees grouped by role ---
      db.all(
        "SELECT id, first_name, last_name, role FROM employees WHERE is_active = 1 AND is_sick = 0 ORDER BY role, last_name",
        [],
        (empErr, employees) => {
          if (empErr) return res.status(500).json({ error: empErr.message });
          if (employees.length === 0)
            return res.json({
              message: "No active employees to schedule.",
              generated: 0,
            });

          // Group by role
          const byRole = {};
          employees.forEach((e) => {
            if (!byRole[e.role]) byRole[e.role] = [];
            byRole[e.role].push({ ...e, shiftCount: 0 }); // shiftCount = fairness counter
          });

          const fromDate = weekDates[0];
          const toDate = weekDates[weekDates.length - 1];

          const doGenerate = () => {
            // --- 3. Load existing shift counts for fairness baseline ---
            db.all(
              `SELECT employee_id, COUNT(*) as cnt FROM shift_assignments WHERE shift_date BETWEEN ? AND ? GROUP BY employee_id`,
              [fromDate, toDate],
              (fcErr, fcRows) => {
                const fcMap = {};
                (fcRows || []).forEach((r) => (fcMap[r.employee_id] = r.cnt));
                // Apply to employee pools
                Object.values(byRole).forEach((pool) =>
                  pool.forEach((e) => {
                    e.shiftCount = fcMap[e.id] || 0;
                  }),
                );

                // --- 4. Generate assignments ---
                const insertRows = [];
                const gaps = [];

                for (const date of weekDates) {
                  for (const slot of slots) {
                    for (const [role, required] of Object.entries(
                      staffingReq,
                    )) {
                      const needed = parseInt(required, 10) || 0;
                      if (needed <= 0) continue;
                      const pool = byRole[role] || [];
                      if (pool.length === 0) {
                        gaps.push({
                          date,
                          slot: slot.name,
                          role,
                          needed,
                          available: 0,
                        });
                        continue;
                      }
                      // Sort by fewest shifts assigned (fairness)
                      pool.sort((a, b) => a.shiftCount - b.shiftCount);
                      const picked = pool.slice(0, needed);
                      if (picked.length < needed) {
                        gaps.push({
                          date,
                          slot: slot.name,
                          role,
                          needed,
                          available: pool.length,
                        });
                      }
                      picked.forEach((emp) => {
                        insertRows.push([
                          emp.id,
                          date,
                          slot.name,
                          slot.start,
                          slot.end,
                          null,
                        ]);
                        emp.shiftCount++; // Update in-memory fairness counter
                      });
                    }

                    // If NO role-based staffing configured at all, fall back to all active employees
                    if (Object.keys(staffingReq).length === 0) {
                      employees.sort(
                        (a, b) => (fcMap[a.id] || 0) - (fcMap[b.id] || 0),
                      );
                      const pick = employees.slice(0, 2);
                      pick.forEach((emp) => {
                        insertRows.push([
                          emp.id,
                          date,
                          slot.name,
                          slot.start,
                          slot.end,
                          null,
                        ]);
                        fcMap[emp.id] = (fcMap[emp.id] || 0) + 1;
                      });
                    }
                  }
                }

                if (insertRows.length === 0) {
                  return res.json({
                    message:
                      "Nothing to schedule. Check Blueprint staffing requirements.",
                    generated: 0,
                    gaps,
                  });
                }

                // --- 5. Batch insert ---
                let done = 0,
                  hadError = false;
                insertRows.forEach((row) => {
                  db.run(
                    "INSERT INTO shift_assignments (employee_id, shift_date, slot, start_time, end_time, assigned_by) VALUES (?,?,?,?,?,?)",
                    row,
                    (iErr) => {
                      if (iErr) {
                        hadError = true;
                        console.error(
                          "[SmartScheduler] Insert error:",
                          iErr.message,
                        );
                      }
                      done++;
                      if (done === insertRows.length) {
                        io.emit("db_updated", { module: "shift_assignments" });
                        res.json({
                          message: `Generated ${insertRows.length} shift assignments.`,
                          generated: insertRows.length,
                          gaps: gaps.length > 0 ? gaps : undefined,
                        });
                      }
                    },
                  );
                });
              },
            );
          };

          // --- Optionally clear existing week before generating ---
          if (clear_existing) {
            db.run(
              "DELETE FROM shift_assignments WHERE shift_date BETWEEN ? AND ?",
              [fromDate, toDate],
              doGenerate,
            );
          } else {
            doGenerate();
          }
        },
      );
    },
  );
});

// ==== PAYROLL ENDPOINTS ====
app.get("/api/payroll/status", authenticateToken, (req, res) => {
  const monthYear = req.query.month;
  if (!monthYear) return res.status(400).json({ error: "Month is required" });

  db.all(
    `
        SELECT e.id, e.first_name, e.last_name, e.role, e.salary, e.created_at,
               (SELECT SUM(amount) FROM payroll_records WHERE employee_id = e.id) as total_paid_all_time,
               (SELECT SUM(amount) FROM payroll_records WHERE employee_id = e.id AND month_year = ?) as paid_this_month,
               (SELECT MAX(paid_at) FROM payroll_records WHERE employee_id = e.id AND month_year = ?) as paid_at
        FROM employees e
        WHERE e.salary > 0 AND e.is_active = 1
    `,
    [monthYear, monthYear],
    (err, rows) => {
      if (err) return res.status(500).json({ error: "Database error" });

      const [selYear, selMonth] = monthYear.split("-");
      const selDate = new Date(selYear, parseInt(selMonth) - 1, 1);

      rows.forEach((emp) => {
        const createdDate = new Date(emp.created_at || new Date());
        let months =
          (selDate.getFullYear() - createdDate.getFullYear()) * 12 +
          (selDate.getMonth() - createdDate.getMonth()) +
          1;
        if (months < 1) months = 1;

        const totalExpected = months * emp.salary;
        const totalPaidAllTime = emp.total_paid_all_time || 0;
        const paidThisMonth = emp.paid_this_month || 0;

        let arrears =
          totalExpected - emp.salary - (totalPaidAllTime - paidThisMonth);
        if (arrears < 0) arrears = 0;

        emp.arrears = arrears;
        emp.paid_amount = paidThisMonth;
        emp.total_due = arrears + emp.salary;
      });

      res.json({ employees: rows });
    },
  );
});

app.post("/api/payroll", authenticateToken, (req, res) => {
  if (
    req.user.role !== "CEO" &&
    req.user.role !== "HR" &&
    req.user.role !== "Admin"
  ) {
    return res.status(403).json({ error: "Unauthorized to process payroll" });
  }

  const { employee_id, month_year, amount } = req.body;
  if (!employee_id || !month_year || !amount) {
    return res.status(400).json({ error: "Missing payroll data" });
  }

  // Insert into transactions (SME Finance)
  db.get(
    "SELECT first_name, last_name FROM employees WHERE id = ?",
    [employee_id],
    (err, emp) => {
      if (err || !emp)
        return res.status(404).json({ error: "Employee not found" });

      const desc = `Payroll Advance/Payment: ${emp.first_name} ${emp.last_name} - ${month_year}`;
      db.run(
        "INSERT INTO transactions (amount, type, description, recorded_by, payment_status) VALUES (?, ?, ?, ?, ?)",
        [amount, "EXPENSE", desc, req.user.id, "PAID"],
        function (err) {
          if (err)
            return res
              .status(500)
              .json({ error: "Failed to record expense transaction" });

          const txId = this.lastID;

          // Insert into payroll_records
          db.run(
            "INSERT INTO payroll_records (employee_id, month_year, amount, transaction_id) VALUES (?, ?, ?, ?)",
            [employee_id, month_year, amount, txId],
            function (err) {
              if (err)
                return res
                  .status(500)
                  .json({ error: "Failed to record payroll" });

              emitAndBust("transactions", "finance_summary");
              res.json({
                success: true,
                message: "Payroll processed",
                record_id: this.lastID,
                transaction_id: txId,
              });
            },
          );
        },
      );
    },
  );
});

// 19. Notices (Staff Board)
app.get("/api/notices", authenticateToken, (req, res) => {
  db.all(
    "SELECT * FROM notices ORDER BY created_at DESC LIMIT 50",
    [],
    (err, rows) => {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ notices: rows || [] });
    },
  );
});

app.post("/api/notices", authenticateToken, (req, res) => {
  const { title, content } = req.body;
  if (!title || !content)
    return res.status(400).json({ error: "Title and content are required." });
  db.run(
    "INSERT INTO notices (title, content, author_role) VALUES (?, ?, ?)",
    [title, content, req.user.role],
    function (err) {
      if (err) return res.status(500).json({ error: err.message });
      io.emit("db_updated", { module: "notices" });
      res.json({ id: this.lastID, message: "Notice posted." });
    },
  );
});

app.delete("/api/notices/:id", authenticateToken, (req, res) => {
  const _role = (req.user.role || "").toLowerCase();
  if (_role !== "ceo" && _role !== "hr" && _role !== "admin" && _role !== "tech" && _role !== "manager") {
    return res
      .status(403)
      .json({ error: "Forbidden: Only administrators can delete notices." });
  }
  db.run("DELETE FROM notices WHERE id = ?", [req.params.id], function (err) {
    if (err) return res.status(500).json({ error: err.message });
    io.emit("db_updated", { module: "notices" });
    res.json({ message: "Notice deleted." });
  });
});

// ---- Deliveries API ----
app.get("/api/deliveries/pending-cod", authenticateToken, (req, res) => {
  const currentSchema = getSchema();
  if (currentSchema === "public" && req.user && req.user.role !== "TECH") {
    // Tenant users should never see public schema orders
    return res.json([]);
  }

  const userRole = (req.user && req.user.role ? req.user.role : "").toUpperCase();
  const rawName = req.user && req.user.name ? req.user.name : "";
  const userFirstName = rawName.trim().split(/\s+/)[0] || "";

  // Only show pending orders from the last 30 days — anything older is a stale/orphaned record
  const cutoff30Days = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();

  // The POS Pending tab only shows Waiter / COD table orders (Customer Invoices are moved to Financial Hub)
  let sql = `
        SELECT 
            p.id as pos_order_id,
            d.id as delivery_id,
            COALESCE(d.client_name, p.buyer_name, 'Table / Walk-in') as client_name, 
            COALESCE(d.client_phone, p.buyer_phone, '') as client_phone, 
            COALESCE(d.client_location, 'In-Store') as client_location,
            p.id as order_id, 
            p.total_amount, 
            p.transaction_id, 
            p.invoice_number,
            t.payment_status,
            p.buyer_name,
            p.buyer_phone,
            COALESCE(p.served_by, CASE WHEN LOWER(ew.role) = 'waiter' THEN ew.first_name WHEN LOWER(ec.role) = 'waiter' THEN ec.first_name ELSE NULL END) as served_by,
            COALESCE(p.waiter_id, CASE WHEN LOWER(ew.role) = 'waiter' THEN ew.id WHEN LOWER(ec.role) = 'waiter' THEN ec.id ELSE NULL END) as waiter_id
        FROM pos_orders p
        JOIN transactions t ON p.transaction_id = t.id
        LEFT JOIN deliveries d ON d.order_id = p.id
        LEFT JOIN employees ew ON p.waiter_id = ew.id
        LEFT JOIN employees ec ON p.cashier_id = ec.id
        WHERE p.payment_method = 'COD' AND t.payment_status = 'PENDING'
          AND t.transaction_date >= ?
          AND EXISTS (SELECT 1 FROM order_items oi_chk WHERE oi_chk.pos_order_id = p.id)
  `;
  const params = [cutoff30Days];

  // Waiters only get the orders they personally created/worked on
  if (userRole === "WAITER") {
    sql += ` AND (p.waiter_id = ? OR LOWER(p.served_by) = LOWER(?)) `;
    params.push(req.user.id, userFirstName);
  }

  sql += ` ORDER BY COALESCE(p.invoice_number, p.id) DESC, p.id DESC`;

  db.all(sql, params, (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    if (!rows || rows.length === 0) return res.json([]);
    const orderIds = rows.map((r) => parseInt(r.pos_order_id, 10)).filter((id) => !isNaN(id) && id > 0);
    if (!orderIds.length) {
      rows.forEach(r => r.items = []);
      return res.json(rows);
    }
    const placeholders = orderIds.map(() => "?").join(",");
    db.all(
      `SELECT oi.pos_order_id, oi.product_id as id, oi.product_name as name, oi.qty, oi.price, oi.total
       FROM order_items oi WHERE oi.pos_order_id IN (${placeholders})`,
      orderIds,
      (itemErr, items) => {
        if (itemErr) {
          console.error("[pending-cod] Error querying order_items:", itemErr.message);
        }
        const itemMap = {};
        if (items && Array.isArray(items)) {
          items.forEach((it) => {
            const pId = Number(it.pos_order_id);
            if (!itemMap[pId]) itemMap[pId] = [];
            itemMap[pId].push(it);
          });
        }
        rows.forEach((r) => {
          r.items = itemMap[Number(r.pos_order_id)] || [];
        });
        res.json(rows);
      }
    );
  });
});

// Customer Invoices API (Unpaid invoices moved to Financial Tab — Supervisor, CEO, Admin only)
app.get("/api/customer-invoices", authenticateToken, (req, res) => {
  const role = (req.user && req.user.role ? req.user.role : "").toUpperCase();
  const isAllowed = ["CEO", "SUPERVISOR", "ADMIN", "MANAGER", "TECH"].includes(role) || req.user.name === "System Technician";
  if (!isAllowed) {
    return res.status(403).json({ error: "Access denied. Only Supervisor and CEO can access Customer Invoices." });
  }

  // Only show pending invoices from the last 30 days — anything older is a stale/orphaned record
  const cutoff30Days = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();

  const sql = `
        SELECT 
            p.id as pos_order_id,
            COALESCE(p.buyer_name, 'Customer') as client_name, 
            COALESCE(p.buyer_phone, '') as client_phone, 
            p.id as order_id, 
            p.total_amount, 
            p.transaction_id, 
            p.invoice_number,
            t.payment_status,
            t.transaction_date,
            p.order_date,
            COALESCE(p.served_by, ew.first_name, ec.first_name, 'Cashier') as served_by
        FROM pos_orders p
        JOIN transactions t ON p.transaction_id = t.id
        LEFT JOIN employees ew ON p.waiter_id = ew.id
        LEFT JOIN employees ec ON p.cashier_id = ec.id
        WHERE p.payment_method IN ('INVOICE', 'COD') AND t.payment_status = 'PENDING'
          AND t.transaction_date >= ?
          AND EXISTS (SELECT 1 FROM order_items oi_chk WHERE oi_chk.pos_order_id = p.id)
        ORDER BY COALESCE(p.invoice_number, p.id) DESC, p.id DESC
  `;
  db.all(sql, [cutoff30Days], (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    res.json(rows || []);
  });
});

// Use pos_order_id to mark COD/Invoice as received, since Invoices don't have delivery records
app.post("/api/pos_orders/:id/cod-received", authenticateToken, async (req, res) => {
  try {
    const userRoleNow = (req.user && req.user.role ? req.user.role : "").toUpperCase();
    if (userRoleNow === "CASHIER") {
      const openShift = await new Promise((resolve) => {
        db.get(
          "SELECT id FROM cashier_shifts WHERE cashier_id = ? AND status = 'OPEN' AND end_time IS NULL ORDER BY id DESC LIMIT 1",
          [req.user.id],
          (err, row) => resolve(row || null)
        );
      });
      if (!openShift) {
        return res.status(403).json({ error: "Please start your shift before collecting payments." });
      }
    }

    let transactionData = null;
    const paymentMethod = (req.body && req.body.payment_method) ? String(req.body.payment_method).toUpperCase() : "CASH";
    let splitFirstMethod = paymentMethod === "SPLIT" ? String(req.body.split_first_method || "CASH").toUpperCase() : "";
    let splitCashAmount = paymentMethod === "SPLIT" ? (parseFloat(req.body.split_first_amount !== undefined ? req.body.split_first_amount : req.body.split_cash_amount) || 0) : 0;
    let splitSecondAmount = paymentMethod === "SPLIT" ? (parseFloat(req.body.split_second_amount) || 0) : 0;
    let splitSecondMethod = paymentMethod === "SPLIT" ? String(req.body.split_second_method || "MOBILE MONEY").toUpperCase() : "";
    if (paymentMethod === "SPLIT" && splitFirstMethod !== "CASH" && splitSecondMethod === "CASH") {
      [splitFirstMethod, splitSecondMethod] = [splitSecondMethod, splitFirstMethod];
      [splitCashAmount, splitSecondAmount] = [splitSecondAmount, splitCashAmount];
    }
    const isCredit = paymentMethod === "CREDIT" || (paymentMethod === "SPLIT" && splitSecondMethod === "CREDIT");
    const amountPaid = req.body && req.body.amount_paid !== undefined ? parseFloat(req.body.amount_paid) || 0 : null;
    const buyerNameInput = req.body && req.body.buyer_name ? String(req.body.buyer_name).trim() : null;
    const buyerPhoneInput = req.body && req.body.buyer_phone ? String(req.body.buyer_phone).trim() : null;
    const desc = paymentMethod === "SPLIT"
      ? `POS Sale (SPLIT: ${splitFirstMethod || "Cash"} UGX ${splitCashAmount.toLocaleString()} + ${splitSecondMethod} UGX ${splitSecondAmount.toLocaleString()})`
      : (isCredit ? "POS Sale (CREDIT)" : `POS Sale (${paymentMethod})`);

    await db.withTransaction(async (q) => {
      const rowRes = await q(
        "SELECT id as pos_order_id, transaction_id, total_amount, buyer_name, buyer_phone, served_by, invoice_number FROM pos_orders WHERE id = ?",
        [req.params.id]
      );
      if (!rowRes.rows || rowRes.rows.length === 0) {
        throw new Error("Order not found");
      }
      const row = rowRes.rows[0];
      const effBuyerName = buyerNameInput || row.buyer_name || "Walk-in";
      const effBuyerPhone = buyerPhoneInput || row.buyer_phone || "";
      const totalAmt = parseFloat(row.total_amount) || 0;

      let effectivePaid = amountPaid !== null ? amountPaid : totalAmt;
      if (paymentMethod === "SPLIT") {
        if (splitSecondMethod === "CREDIT") {
          effectivePaid = splitCashAmount;
        } else {
          effectivePaid = totalAmt;
        }
      } else if (isCredit && effectivePaid >= totalAmt) {
        effectivePaid = 0; // full credit
      }

      const isSplitCredit = paymentMethod === "SPLIT" && splitSecondMethod === "CREDIT";
      const orderDesc = paymentMethod === "SPLIT"
        ? `POS Sale (SPLIT: ${splitFirstMethod || "Cash"} UGX ${splitCashAmount.toLocaleString()} + ${splitSecondMethod} UGX ${splitSecondAmount.toLocaleString()}${isSplitCredit && effBuyerName ? ` - ${effBuyerName}` : ""})`
        : (isCredit ? (effectivePaid > 0 ? `POS Sale (CREDIT: ${effBuyerName} paid UGX ${effectivePaid.toLocaleString()})` : `POS Sale (CREDIT: ${effBuyerName})`) : `POS Sale (${paymentMethod})`);

      await q("UPDATE deliveries SET status = ? WHERE order_id = ?", ["Delivered", row.pos_order_id]);

      const now = new Date().toISOString();
      const paymentStatus = isCredit ? (effectivePaid === 0 ? "UNPAID" : "PARTIAL") : "PAID";
      await q("UPDATE transactions SET recorded_by = ?, payment_status = ?, description = ?, amount = ?, transaction_date = ? WHERE id = ?", [
        req.user.id,
        paymentStatus,
        orderDesc,
        isCredit ? effectivePaid : totalAmt,
        now,
        row.transaction_id
      ]);

      await q(
        "UPDATE pos_orders SET cashier_id = ?, amount_paid = ?, payment_method = ?, buyer_name = ?, buyer_phone = ?, split_cash_amount = ?, split_second_amount = ?, split_second_method = ?, split_first_method = ?, order_date = ? WHERE id = ?",
        [
          req.user.id,
          effectivePaid,
          paymentMethod,
          effBuyerName,
          effBuyerPhone,
          splitCashAmount,
          splitSecondAmount,
          splitSecondMethod,
          splitFirstMethod || "CASH",
          now,
          row.pos_order_id
        ]
      );

      if (isCredit) {
        const balance = paymentMethod === "SPLIT"
          ? splitSecondAmount
          : Math.max(0, totalAmt - effectivePaid);
        await q(
          "INSERT INTO credit_records (buyer_name, buyer_phone, pos_order_id, total_amount, amount_paid, balance) VALUES (?, ?, ?, ?, ?, ?)",
          [effBuyerName, effBuyerPhone, row.pos_order_id, totalAmt, effectivePaid, balance]
        );
      }
      
      transactionData = row;
    });

    const currentSchema = getSchema();
    emitAndBust("transactions", "finance_summary");
    emitToTenant(currentSchema, "db_updated", { module: "pos" });
    emitToTenant(currentSchema, "db_updated", { module: "deliveries" });
    if (isCredit) {
      emitAndBust("credits", "credits");
      emitToTenant(currentSchema, "db_updated", { module: "credits" });
    }

    // Fetch unique sequential receipt_no
    let receipt_no = transactionData.transaction_id;
    try {
      const rnRow = await new Promise((resolve) => {
        db.get("SELECT receipt_no FROM transactions WHERE id = ?", [transactionData.transaction_id], (e, r) => resolve(r));
      });
      receipt_no = rnRow?.receipt_no || transactionData.transaction_id;
    } catch (_) {}

    if (Number(receipt_no) >= RCPT_RECYCLE_THRESHOLD) {
      setTimeout(() => {
        checkAndRecycleReceiptNumbers(currentSchema).catch((e) => console.error(e));
      }, 500);
    }

    res.json({
      success: true,
      transaction_id: transactionData.transaction_id,
      receipt_no,
      invoice_number: transactionData.invoice_number || transactionData.pos_order_id,
      total_amount: transactionData.total_amount,
      client_name: transactionData.buyer_name || "Customer",
      client_location: "",
      served_by: transactionData.served_by || "",
    });
  } catch (err) {
    if (err.message === "Order not found") return res.status(404).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/deliveries", authenticateToken, (req, res) => {
  db.all(
    `SELECT d.*, p.transaction_id as receipt_number FROM deliveries d LEFT JOIN pos_orders p ON d.order_id = p.id ORDER BY d.created_at DESC`,
    [],
    (err, rows) => {
      if (err) return res.status(500).json({ error: err.message });
      if (req.user.role === "Driver") {
        const filtered = rows.filter(
          (r) => !r.driver_id || r.driver_id === req.user.id,
        );
        res.json(filtered);
      } else {
        res.json(rows);
      }
    },
  );
});

app.get("/api/employees/upcoming-pay", authenticateToken, (req, res) => {
  const today = new Date();
  const threeDaysFromNow = new Date();
  threeDaysFromNow.setDate(today.getDate() + 3);

  db.all(
    `SELECT id, first_name, last_name, role, department, salary, next_pay_date FROM employees WHERE is_active = 1 AND next_pay_date IS NOT NULL`,
    [],
    (err, rows) => {
      if (err) return res.status(500).json({ error: err.message });
      const upcoming = rows.filter((r) => {
        const nextPay = new Date(r.next_pay_date);
        return nextPay >= today && nextPay <= threeDaysFromNow;
      });
      res.json(upcoming);
    },
  );
});

app.post("/api/deliveries", authenticateToken, (req, res) => {
  const {
    client_name,
    client_phone,
    client_location,
    driver,
    items,
    fee,
    status,
    notes,
  } = req.body;
  if (!client_name || !client_phone || !client_location)
    return res
      .status(400)
      .json({ error: "Client name, phone and location required." });
  db.run(
    `INSERT INTO deliveries (client_name, client_phone, client_location, status, order_id, created_at)
            VALUES (?, ?, ?, ?, NULL, datetime('now'))`,
    [client_name, client_phone, client_location, status || "Pending"],
    function (err) {
      if (err) return res.status(500).json({ error: err.message });
      // Use order_id column to store fee+driver+items as JSON note (schema extension without migration)
      db.run(`UPDATE deliveries SET order_id=? WHERE id=?`, [
        this.lastID,
        this.lastID,
      ]);
      res.json({ id: this.lastID, success: true });
    },
  );
});

app.post("/api/deliveries/:id/claim", authenticateToken, (req, res) => {
  if (req.user.role !== "Driver")
    return res.status(403).json({ error: "Only drivers can claim jobs." });
  db.get(
    `SELECT driver_id FROM deliveries WHERE id = ?`,
    [req.params.id],
    (err, row) => {
      if (err) return res.status(500).json({ error: err.message });
      if (!row) return res.status(404).json({ error: "Delivery not found." });
      if (row.driver_id)
        return res.status(400).json({ error: "Job already claimed." });

      db.run(
        `UPDATE deliveries SET driver_id = ?, driver_name = ? WHERE id = ?`,
        [req.user.id, req.user.name, req.params.id],
        function (err) {
          if (err) return res.status(500).json({ error: err.message });
          res.json({ success: true });
        },
      );
    },
  );
});

app.patch("/api/deliveries/:id", authenticateToken, (req, res) => {
  const { status } = req.body;
  db.run(
    `UPDATE deliveries SET status=? WHERE id=?`,
    [status, req.params.id],
    function (err) {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ success: true });
    },
  );
});

app.delete("/api/deliveries/:id", authenticateToken, (req, res) => {
  db.run(`DELETE FROM deliveries WHERE id=?`, [req.params.id], function (err) {
    if (err) return res.status(500).json({ error: err.message });
    res.json({ success: true });
  });
});

// ---- Petty Cash API ----
app.get("/api/petty-cash", authenticateToken, (req, res) => {
  const shiftId = req.query.shift_id;
  if (!shiftId) return res.status(400).json({ error: "shift_id is required" });
  db.all(
    `SELECT * FROM petty_cash WHERE shift_id = ? ORDER BY created_at DESC`,
    [shiftId],
    (err, rows) => {
      if (err) return res.status(500).json({ error: err.message });
      res.json(rows);
    },
  );
});

app.post("/api/petty-cash", authenticateToken, (req, res) => {
  const { shift_id, purpose, amount, recorded_by } = req.body;
  if (!shift_id || !purpose || !amount)
    return res.status(400).json({ error: "Missing fields" });
  db.run(
    `INSERT INTO petty_cash (shift_id, purpose, amount, recorded_by) VALUES (?, ?, ?, ?)`,
    [shift_id, purpose, parseFloat(amount), recorded_by || "Unknown"],
    function (err) {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ id: this.lastID, success: true });
    },
  );
});

// --- POS OFFLINE BATCH SYNC ---
app.post("/api/pos/batch-sync", authenticateToken, async (req, res) => {
  const currentSchema = getSchema();
  if (currentSchema === "public" && req.user && req.user.role !== "TECH") {
    console.error(`[BATCH-SYNC BLOCKED] Attempted write to public schema by non-TECH user ${req.user.id} (${req.user.name})`);
    return res.status(403).json({ error: "Invalid tenant schema context. Please refresh or re-login." });
  }

  const { transactions } = req.body;
  if (!Array.isArray(transactions) || transactions.length === 0) {
    return res.status(400).json({ error: "No transactions provided." });
  }

  const syncedIds = [];
  const errors = [];

  for (const tx of transactions) {
    const { client_uuid, payload } = tx;
    if (!client_uuid || !payload) {
      errors.push({ client_uuid, reason: "Missing client_uuid or payload." });
      continue;
    }

    // Idempotency check: was this already synced?
    const already = await new Promise((resolve) =>
      db.get(
        "SELECT id FROM pos_orders WHERE client_uuid = ?",
        [client_uuid],
        (err, row) => resolve(row),
      ),
    );
    if (already) {
      syncedIds.push(client_uuid);
      continue;
    }

    const {
      total_amount,
      items,
      payment_method = "CASH",
      amount_paid,
    } = payload;
    if (!items || items.length === 0) {
      errors.push({ client_uuid, reason: "Empty cart." });
      continue;
    }

    const cashier_id = req.user.id;
    const paid = amount_paid !== undefined ? amount_paid : total_amount;
    const isCredit = (payment_method || "").toUpperCase() === "CREDIT";
    const effectivePaymentMethod =
      payment_method === "INVOICE" ? "COD" : payment_method;
    const payment_status =
      payment_method === "COD" || payment_method === "INVOICE"
        ? "PENDING"
        : (isCredit ? (paid === 0 ? "UNPAID" : "PARTIAL") : "PAID");
    const txType = isCredit ? "GOODS_ON_CREDIT" : "INCOME";
    const txAmount = (payment_status === "PENDING" || isCredit) ? total_amount : paid;
    const description = `POS Sale - Offline Sync (${payment_method})`;
    const now = new Date().toISOString();

    let success = false;
    try {
      let pos_order_id = null;
      await db.withTransaction(async (q) => {
        const txRes = await q(
          "INSERT INTO transactions (amount, type, description, recorded_by, transaction_date, payment_status) VALUES (?, ?, ?, ?, ?, ?)",
          [txAmount, txType, description, cashier_id, now, payment_status]
        );
        const transaction_id = txRes.lastID;

        const orderRes = await q(
          "INSERT INTO pos_orders (cashier_id, total_amount, transaction_id, payment_method, amount_paid, client_uuid) VALUES (?, ?, ?, ?, ?, ?)",
          [cashier_id, total_amount, transaction_id, effectivePaymentMethod, paid, client_uuid]
        );
        pos_order_id = orderRes.lastID;

        for (const item of items) {
          if (item.track_stock === 0) continue; // Made-to-order: no stock tracking
          await q(
            "UPDATE products SET stock = stock - ? WHERE id = ? AND stock >= ?",
            [item.qty, item.id, item.qty]
          );
        }
      });

      // Insert order items AFTER commit (they're non-critical audit records)
      for (const item of items) {
        db.run(
          "INSERT INTO order_items (pos_order_id, product_id, product_name, qty, price, total) VALUES (?, ?, ?, ?, ?, ?)",
          [pos_order_id, item.id, item.name, item.qty, item.price, (item.price || 0) * (item.qty || 1)]
        );
      }

      try { emitToTenant(getSchema(), "db_updated", { module: "pos" }); } catch (e) {}
      success = true;
    } catch (syncErr) {
      console.error("[BATCH-SYNC] Failed to sync tx:", client_uuid, syncErr.message);
    }

    if (success) syncedIds.push(client_uuid);
    else errors.push({ client_uuid, reason: "Server processing failed." });
  }

  console.log(
    `[BATCH-SYNC] ${transactions.length} tx: ${syncedIds.length} synced, ${errors.length} failed.`,
  );
  res.json({ syncedIds, errors });
});


app.post("/api/tech/kiosk", authenticateToken, (req, res) => {
  const _role = (req.user.role || "").toLowerCase();
  if (_role !== "tech" && req.user.name !== "System Technician") {
    return res.status(403).json({ error: "Forbidden: Tech access required" });
  }

  const { browser } = req.body;
  const targetBrowser = browser === "msedge" ? "msedge" : "chrome";
  
  // Note: Windows defaults to chrome.exe / msedge.exe being in the PATH, or standard shell execute resolves them.
  // Using shell: true so `start chrome ...` works natively on Windows.
  const command = `start ${targetBrowser} --kiosk-printing --app=http://localhost:${PORT}`;
  
  const child = spawn(command, { shell: true });
  
  child.on('error', (err) => {
    console.error("Failed to start kiosk process:", err);
    return res.status(500).json({ error: "Failed to launch browser: " + err.message });
  });

  res.json({ message: "Kiosk mode launched on server machine." });
});

// ── AUTOMATED DATABASE ARCHIVES & NUMBER RECYCLING ──────────────────────
app.get("/api/archives", authenticateToken, (req, res) => {
  const schema = (db.asyncLocalStorage && db.asyncLocalStorage.getStore()) || req.user.company_schema || "public";
  const archives = archiver.listArchives(schema);
  res.json({ archives });
});

app.get("/api/archives/download/:filename", authenticateToken, (req, res) => {
  const filename = path.basename(req.params.filename);
  const filePath = path.join(archiver.ARCHIVE_DIR, filename);
  if (!fs.existsSync(filePath)) {
    return res.status(404).json({ error: "Archive file not found" });
  }
  res.download(filePath, filename);
});

app.get("/api/archives/status", authenticateToken, (req, res) => {
  db.get("SELECT setting_value FROM app_settings WHERE setting_key = 'last_auto_archive_date'", [], (err, row) => {
    const lastArchive = row ? row.setting_value : null;
    let nextArchive = null;
    if (lastArchive) {
      const nextDate = new Date(new Date(lastArchive).getTime() + 60 * 24 * 60 * 60 * 1000);
      nextArchive = nextDate.toISOString();
    }
    res.json({
      last_archive: lastArchive,
      next_archive: nextArchive,
      interval_days: 60,
      retention_cutoff_days: 21
    });
  });
});

app.post("/api/archives/run", authenticateToken, async (req, res) => {
  const role = (req.user.role || "").toUpperCase();
  const isAuthorized = ["CEO", "ADMIN", "HR", "MANAGER", "SUPERVISOR", "TECH"].includes(role) || req.user.name === "System Technician";
  if (!isAuthorized) {
    return res.status(403).json({ error: "Forbidden: You do not have permission to run database archives." });
  }
  try {
    const { dryRun = false, ageDays = 21 } = req.body;
    const result = await archiver.archiveOldTransactions({
      dryRun: !!dryRun,
      ageDays: parseInt(ageDays, 10) || 21,
      archivedBy: `${req.user.name || 'User'} (${role})`
    });
    res.json(result);
  } catch (err) {
    console.error("[ARCHIVER API] Error:", err.message);
    res.status(500).json({ error: "Archive failed: " + err.message });
  }
});

// Manual / Tech trigger for receipt recycling
app.post("/api/tech/recycle-receipts", authenticateToken, async (req, res) => {
  const role = (req.user && req.user.role ? req.user.role : "").toUpperCase();
  if (role !== "TECH" && role !== "CEO" && role !== "ADMIN") {
    return res.status(403).json({ error: "Access denied." });
  }
  const force = req.body && (req.body.force === true || req.body.force === "true");
  const schema = getSchema();
  await checkAndRecycleReceiptNumbers(schema, force);
  res.json({ success: true, message: `Receipt recycling check finished for schema "${schema}".` });
});

// Start Server
io.on("connection", (socket) => {
  // Extract token or prefix from socket handshake (auth, query, or cookie)
  let prefix = "";
  const token = socket.handshake.auth?.token || socket.handshake.query?.token;
  if (token) {
    try {
      const decoded = jwt.verify(token, JWT_SECRET);
      if (decoded && decoded.prefix) prefix = decoded.prefix;
      if (decoded && decoded.role === "TECH") prefix = "public";
    } catch (_) {}
  }
  if (!prefix) {
    prefix = socket.handshake.auth?.prefix || socket.handshake.query?.prefix || "public";
  }
  const cleanPrefix = String(prefix).toLowerCase().trim();
  const schema = (cleanPrefix === "public" || cleanPrefix === "demo") ? cleanPrefix : "t_" + cleanPrefix;

  socket.join(schema);
  socket.tenantSchema = schema;

  // Allow client to explicitly join/switch tenant room on login
  socket.on("join_tenant", (p) => {
    if (p) {
      const clean = String(p).toLowerCase().trim();
      const s = (clean === "public" || clean === "demo") ? clean : "t_" + clean;
      socket.join(s);
      socket.tenantSchema = s;
    }
  });
});

server
  .listen(PORT, "0.0.0.0", () => {
    // Ensure all existing tenant schemas have all tables (runs missing CREATE TABLE IF NOT EXISTS)
    // This fixes "relation does not exist" errors after new tables are added to the schema.
    if (db.ensureAllTenantSchemas) {
      db.ensureAllTenantSchemas().then(() => {
        console.log("[MIGRATE] All tenant schema migrations complete.");
      }).catch(err => {
        console.error("[MIGRATE] Startup migration error:", err.message);
      });
    }

    // Initialize global tech_users and companies tables
    asyncLocalStorage.run("public", () => {
      let execSqlTech = `CREATE TABLE IF NOT EXISTS tech_users (
            id SERIAL PRIMARY KEY,
            username TEXT UNIQUE,
            password TEXT,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )`;
      let execSqlComp = `CREATE TABLE IF NOT EXISTS companies (
            id SERIAL PRIMARY KEY,
            prefix TEXT UNIQUE,
            name TEXT,
            status TEXT DEFAULT 'ACTIVE',
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )`;
      // Handle SQLite syntax if not postgres
      if (require("./database").dbPath) {
        // simple check if SQLite
        execSqlTech = execSqlTech
          .replace(/SERIAL PRIMARY KEY/g, "INTEGER PRIMARY KEY AUTOINCREMENT")
          .replace(/TIMESTAMP/g, "DATETIME");
        execSqlComp = execSqlComp
          .replace(/SERIAL PRIMARY KEY/g, "INTEGER PRIMARY KEY AUTOINCREMENT")
          .replace(/TIMESTAMP/g, "DATETIME");
      }
      db.run(execSqlComp, [], (err) => {
        if (err) console.error("Error creating companies table:", err.message);
        else {
          const compCols = [
            "status TEXT DEFAULT 'ACTIVE'",
            "business_type TEXT DEFAULT 'supermarket'",
            "location TEXT DEFAULT 'Kampala, Uganda'",
            "logo_url TEXT DEFAULT ''",
            "currency TEXT DEFAULT 'Sh'",
            "theme_color TEXT DEFAULT '#0284c7'",
            "theme_accent TEXT DEFAULT '#f59e0b'",
            "theme_sidebar TEXT DEFAULT '#0f172a'",
            "enabled_tabs TEXT DEFAULT '[\"register\",\"orders\",\"pending\",\"customer\",\"inventory\",\"shift\",\"returns\",\"invoice\",\"debtors\",\"creditors\",\"transactions\",\"finance\",\"settings\"]'",
            "pause_schedule_start TEXT",
            "pause_schedule_end TEXT"
          ];
          compCols.forEach(col => {
            db.run(`ALTER TABLE companies ADD COLUMN ${col}`, () => {});
          });

          // Check if companies is empty; if so, seed demo companies
          db.get("SELECT COUNT(*) as count FROM companies", [], (cErr, cRow) => {
            if (!cErr && (!cRow || parseInt(cRow.count) === 0)) {
              db.run(
                `INSERT INTO companies (
                  prefix, name, status, business_type, location, logo_url, currency, theme_color, theme_accent, theme_sidebar, enabled_tabs
                ) VALUES (?, ?, 'ACTIVE', ?, ?, ?, ?, ?, ?, ?, ?)`,
                [
                  "JOMISH",
                  "Jomish POS Store",
                  "supermarket",
                  "Kampala, Uganda",
                  "favicon.png",
                  "Sh",
                  "#0284c7",
                  "#f59e0b",
                  "#0f172a",
                  JSON.stringify(["register", "orders", "pending", "customer", "inventory", "shift", "returns", "invoice", "debtors", "creditors", "transactions", "finance", "settings"])
                ],
                () => {
                  console.log("[STARTUP] Seeded default company 'Jomish POS Store' (JOMISH).");
                }
              );
            } else {
              // Ensure existing companies have finance & transactions in enabled_tabs
              db.all("SELECT prefix, enabled_tabs FROM companies", [], (compErr, compRows) => {
                if (!compErr && Array.isArray(compRows)) {
                  compRows.forEach(c => {
                    let cTabs = [];
                    try {
                      cTabs = typeof c.enabled_tabs === "string" ? JSON.parse(c.enabled_tabs) : (c.enabled_tabs || []);
                    } catch (_) {}
                    let changed = false;
                    ["invoice", "debtors", "creditors", "transactions", "finance"].forEach(tab => {
                      if (!cTabs.includes(tab)) {
                        cTabs.push(tab);
                        changed = true;
                      }
                    });
                    if (changed) {
                      db.run("UPDATE companies SET enabled_tabs = ? WHERE prefix = ?", [JSON.stringify(cTabs), c.prefix], () => {});
                    }
                  });
                }
              });
            }
          });
        }
      });
      db.run(execSqlTech, [], (err) => {
        if (err) console.error("Error creating tech_users table:", err.message);
        else {
          db.get(
            "SELECT COUNT(*) as count FROM tech_users",
            async (err, row) => {
              if (!err && row && parseInt(row.count) === 0) {
                const defaultHash = await bcrypt.hash("Jomish9!!", 10);
                db.run(
                  "INSERT INTO tech_users (username, password) VALUES (?, ?)",
                  ["tech", defaultHash],
                );
              }
            },
          );
        }
      });

      // Scheduled pause checker
      setInterval(() => {
        try {
          const now = new Date();
          db.all("SELECT prefix, status, pause_schedule_start, pause_schedule_end FROM companies WHERE pause_schedule_start IS NOT NULL OR pause_schedule_end IS NOT NULL", [], (err, rows) => {
            if (err || !rows) return;
            rows.forEach(c => {
              let shouldBePaused = c.status === "PAUSED";
              const start = c.pause_schedule_start ? new Date(c.pause_schedule_start) : null;
              const end = c.pause_schedule_end ? new Date(c.pause_schedule_end) : null;

              if (start && start <= now) {
                if (!end || end > now) shouldBePaused = true;
                else if (end && end <= now) shouldBePaused = false;
              }
              if (end && end <= now && c.status === "PAUSED") shouldBePaused = false;

              const targetStatus = shouldBePaused ? "PAUSED" : "ACTIVE";
              if (targetStatus !== c.status) {
                db.run("UPDATE companies SET status = ? WHERE prefix = ?", [targetStatus, c.prefix], () => {
                  console.log(`[SCHEDULED PAUSE] Company ${c.prefix} auto-toggled to ${targetStatus}`);
                });
              }
            });
          });
        } catch (_) {}
      }, 60000);
    });

    const interfaces = os.networkInterfaces();

    // Explicitly find and log the local IP for the user
    for (const name of Object.keys(interfaces)) {
      for (const net of interfaces[name]) {
        if (net.family === "IPv4" && !net.internal) {
        }
      }
    }

    // Migration: add nickname column if it doesn't exist yet
    db.run(`ALTER TABLE employees ADD COLUMN nickname TEXT`, (err) => {
      if (err && !(err.message || "").includes("duplicate column")) {
        console.warn("[MIGRATION] nickname column:", err.message);
      } else if (!err) {
        console.log(
          "[MIGRATION] employees.nickname column added successfully.",
        );
      }
    });

    // Migrations for POS and Deliveries features
    const migrations = [
      `ALTER TABLE deliveries ADD COLUMN driver_id INTEGER`,
      `ALTER TABLE deliveries ADD COLUMN driver_name TEXT`,
      `ALTER TABLE pos_orders ADD COLUMN client_uuid TEXT`,
    ];

    migrations.forEach((q) => {
      db.run(q, (err) => {
        if (err && !(err.message || "").includes("duplicate column")) {
          console.warn("[MIGRATION] POS/Deliveries:", err.message);
        }
      });
    });
    ensureCashierShiftsSchema();
    archiver.ensureArchiveSchema();
    archiver.startArchiveScheduler();

    // Auto-open shift on startup if closed
    db.get("SELECT status FROM shifts ORDER BY id DESC LIMIT 1", (err, row) => {
      if (!err && (!row || row.status === "CLOSED")) {
        db.run(
          "INSERT INTO shifts (opened_by, status) VALUES (0, ?)",
          ["OPEN"],
          (err) => {
            if (!err) {
              db.run("UPDATE employees SET is_present = 0");
              console.log(
                "[AUTO-SHIFT] Operational shift automatically opened at startup.",
              );
            }
          },
        );
      }
    });

    // Broadcast service via mDNS (Bonjour) only on local LAN runs (not in cloud containers)
    if (bonjour) {
      try {
        bonjour.publish({
          name: config.mDNS_name || "business-system",
          type: "http",
          port: PORT,
        });
        console.log(
          `Service advertised locally as ${config.mDNS_name || "business-system"}.local`,
        );
      } catch (_) {}
    }
  })
  .on("error", (err) => {
    if (err.code === "EADDRINUSE") {
      console.error(
        `Port ${PORT} is already in use! Please close other server windows or restart using the .bat file.`,
      );
      process.exit(1);
    } else {
      console.error("Server error:", err);
    }
  });

