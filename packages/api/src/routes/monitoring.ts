import { Router, type IRouter } from "express";
import multer from "multer";
import path from "path";
import { prisma } from "@techbubble/database";
import {
  DEFAULT_CAPTURE_INTERVAL_SECONDS,
  DEFAULT_IDLE_THRESHOLD_SECONDS,
  generateMonitoringDeviceToken,
  hashMonitoringDeviceToken,
  MAX_CAPTURE_INTERVAL_SECONDS,
  MAX_IDLE_THRESHOLD_SECONDS,
  MIN_CAPTURE_INTERVAL_SECONDS,
  MIN_IDLE_THRESHOLD_SECONDS,
} from "../lib/monitoring-token.js";
import { persistUploadedBuffer } from "../lib/upload-persist.js";
import {
  requireMonitoringDevice,
  type MonitoringDeviceRequest,
} from "../middleware/requireMonitoringDevice.js";
import type { AuthRequest } from "../middleware/auth.js";

const router: IRouter = Router();
const adminRouter: IRouter = Router();

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 12 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname || "").toLowerCase();
    const mt = (file.mimetype || "").toLowerCase();
    const okExt = /\.(jpe?g|png|webp)$/i.test(ext);
    const okMt = /^image\/(jpe?g|png|webp)$/.test(mt) || mt === "image/jpg";
    if (okExt || okMt || !file.originalname) {
      return cb(null, true);
    }
    cb(new Error("Only JPEG, PNG, or WebP screenshots are allowed"));
  },
});

async function getOrCreateSettings() {
  return prisma.monitoringSettings.upsert({
    where: { id: "default" },
    create: {
      id: "default",
      enabled: false,
      idleTrackingEnabled: true,
      captureIntervalSeconds: DEFAULT_CAPTURE_INTERVAL_SECONDS,
      idleThresholdSeconds: DEFAULT_IDLE_THRESHOLD_SECONDS,
    },
    update: {},
  });
}

/**
 * Agent heartbeats about every 15s. A longer gap means the machine slept,
 * lost network, or the process was suspended — that offline time must not
 * count as online.
 */
const HEARTBEAT_STALE_MS = 90_000;
/** Cap for reconstructing legacy online time from screenshot spacing. */
const LEGACY_ACTIVITY_GAP_CAP_MS = 35 * 60 * 1000;

function wallClockMs(startedAt: Date, lastHeartbeatAt: Date, endedAt: Date | null): number {
  const end = endedAt ?? lastHeartbeatAt;
  return Math.max(0, end.getTime() - startedAt.getTime());
}

function msToMinutes(ms: number): number {
  return Math.round(ms / 60000);
}

/**
 * Online / active / idle minutes from credited heartbeat time.
 * Online = active (input) + idle (awake, no input).
 * Falls back to wall-clock / screenshot spacing for legacy sessions.
 */
function sessionTimeMinutes(session: {
  startedAt: Date;
  lastHeartbeatAt: Date;
  endedAt: Date | null;
  activeMs?: bigint | number | null;
  idleMs?: bigint | number | null;
  screenshots?: { capturedAt: Date }[];
}): { onlineMinutes: number; activeMinutes: number; idleMinutes: number } {
  const activeMs = Number(session.activeMs ?? 0);
  const idleMs = Number(session.idleMs ?? 0);
  const credited = activeMs + idleMs;
  if (credited > 0) {
    return {
      onlineMinutes: msToMinutes(credited),
      activeMinutes: msToMinutes(activeMs),
      idleMinutes: msToMinutes(idleMs),
    };
  }

  const wall = wallClockMs(session.startedAt, session.lastHeartbeatAt, session.endedAt);
  if (wall <= LEGACY_ACTIVITY_GAP_CAP_MS * 2) {
    const mins = msToMinutes(wall);
    return { onlineMinutes: mins, activeMinutes: mins, idleMinutes: 0 };
  }

  const shots = [...(session.screenshots || [])].sort(
    (a, b) => a.capturedAt.getTime() - b.capturedAt.getTime(),
  );
  if (shots.length === 0) {
    const mins = msToMinutes(Math.min(wall, HEARTBEAT_STALE_MS));
    return { onlineMinutes: mins, activeMinutes: mins, idleMinutes: 0 };
  }

  let ms = 0;
  const end = session.endedAt ?? session.lastHeartbeatAt;
  ms += Math.min(
    Math.max(0, shots[0]!.capturedAt.getTime() - session.startedAt.getTime()),
    LEGACY_ACTIVITY_GAP_CAP_MS,
  );
  for (let i = 1; i < shots.length; i++) {
    const gap = shots[i]!.capturedAt.getTime() - shots[i - 1]!.capturedAt.getTime();
    ms += Math.min(Math.max(0, gap), LEGACY_ACTIVITY_GAP_CAP_MS);
  }
  ms += Math.min(
    Math.max(0, end.getTime() - shots[shots.length - 1]!.capturedAt.getTime()),
    LEGACY_ACTIVITY_GAP_CAP_MS,
  );
  const mins = msToMinutes(ms);
  return { onlineMinutes: mins, activeMinutes: mins, idleMinutes: 0 };
}

function sessionDurationMinutes(session: {
  startedAt: Date;
  lastHeartbeatAt: Date;
  endedAt: Date | null;
  activeMs?: bigint | number | null;
  idleMs?: bigint | number | null;
  screenshots?: { capturedAt: Date }[];
}): number {
  return sessionTimeMinutes(session).onlineMinutes;
}

async function estimateActiveMsFromScreenshots(
  sessionId: string,
  startedAt: Date,
  endAt: Date,
): Promise<bigint> {
  const shots = await prisma.monitoringScreenshot.findMany({
    where: { sessionId },
    orderBy: { capturedAt: "asc" },
    select: { capturedAt: true },
  });
  if (shots.length === 0) {
    return BigInt(Math.min(wallClockMs(startedAt, endAt, endAt), HEARTBEAT_STALE_MS));
  }
  let ms = 0;
  ms += Math.min(
    Math.max(0, shots[0]!.capturedAt.getTime() - startedAt.getTime()),
    LEGACY_ACTIVITY_GAP_CAP_MS,
  );
  for (let i = 1; i < shots.length; i++) {
    const gap = shots[i]!.capturedAt.getTime() - shots[i - 1]!.capturedAt.getTime();
    ms += Math.min(Math.max(0, gap), LEGACY_ACTIVITY_GAP_CAP_MS);
  }
  ms += Math.min(
    Math.max(0, endAt.getTime() - shots[shots.length - 1]!.capturedAt.getTime()),
    LEGACY_ACTIVITY_GAP_CAP_MS,
  );
  return BigInt(ms);
}

/**
 * Return the active session, or start a new one. If the open session's last
 * heartbeat is stale (sleep / offline), close it at lastHeartbeatAt and open
 * a fresh session at `now` so the gap is not counted as online time.
 *
 * Also repairs pre-fix long open sessions that never split across sleep
 * (activeMs still 0 while wall-clock spans many hours).
 */
async function getOrOpenSession(deviceId: string, adminUserId: string, now = new Date()) {
  const open = await prisma.monitoringSession.findFirst({
    where: { deviceId, endedAt: null },
    orderBy: { startedAt: "desc" },
  });
  if (!open) {
    return prisma.monitoringSession.create({
      data: {
        deviceId,
        adminUserId,
        startedAt: now,
        lastHeartbeatAt: now,
        activeMs: BigInt(0),
        idleMs: BigInt(0),
      },
    });
  }

  const gapMs = now.getTime() - open.lastHeartbeatAt.getTime();
  const wallMs = now.getTime() - open.startedAt.getTime();
  const credited = Number(open.activeMs ?? 0) + Number(open.idleMs ?? 0);
  const needsSleepSplit = gapMs > HEARTBEAT_STALE_MS;
  // Long wall-clock with little/no credited time ⇒ session spanned sleep before activeMs existed.
  const needsLegacyRepair =
    wallMs > LEGACY_ACTIVITY_GAP_CAP_MS * 2 && credited < wallMs * 0.25;

  if (needsSleepSplit || needsLegacyRepair) {
    const endAt = open.lastHeartbeatAt;
    const estimated = await estimateActiveMsFromScreenshots(open.id, open.startedAt, endAt);
    const finalActiveMs = BigInt(Math.max(Number(open.activeMs ?? 0), Number(estimated)));
    await prisma.monitoringSession.update({
      where: { id: open.id },
      data: {
        endedAt: endAt,
        activeMs: finalActiveMs,
      },
    });
    return prisma.monitoringSession.create({
      data: {
        deviceId,
        adminUserId,
        startedAt: now,
        lastHeartbeatAt: now,
        activeMs: BigInt(0),
        idleMs: BigInt(0),
      },
    });
  }

  return open;
}

/** Credit heartbeat gap to active (input) or idle (no input) while awake. */
async function touchSessionHeartbeat(
  sessionId: string,
  lastHeartbeatAt: Date,
  now: Date,
  idle = false,
) {
  const gapMs = Math.max(0, now.getTime() - lastHeartbeatAt.getTime());
  const creditMs = gapMs <= HEARTBEAT_STALE_MS ? gapMs : 0;
  return prisma.monitoringSession.update({
    where: { id: sessionId },
    data: {
      lastHeartbeatAt: now,
      ...(creditMs > 0
        ? idle
          ? { idleMs: { increment: BigInt(creditMs) } }
          : { activeMs: { increment: BigInt(creditMs) } }
        : {}),
    },
  });
}

/** POST /api/monitor/enroll — public; email must match active AdminUser.
 * One active device per email. Pass replaceExisting: true to revoke the old device and link this one.
 */
router.post("/enroll", async (req, res) => {
  try {
    const emailRaw = typeof req.body?.email === "string" ? req.body.email.trim() : "";
    if (!emailRaw) {
      return res.status(400).json({ error: "Email is required" });
    }
    const email = emailRaw.toLowerCase();
    const deviceName =
      typeof req.body?.deviceName === "string" ? req.body.deviceName.trim().slice(0, 200) : "";
    const platformRaw =
      typeof req.body?.platform === "string" ? req.body.platform.trim().toLowerCase() : "unknown";
    const platform = ["darwin", "win32", "linux"].includes(platformRaw) ? platformRaw : "unknown";
    const replaceExisting = Boolean(req.body?.replaceExisting);

    const user = await prisma.adminUser.findFirst({
      where: { email: { equals: email, mode: "insensitive" }, active: true },
      select: { id: true, email: true, name: true },
    });
    if (!user) {
      return res.status(404).json({ error: "No matching active user for that email" });
    }

    const existing = await prisma.monitoringDevice.findFirst({
      where: { adminUserId: user.id, revokedAt: null },
      orderBy: { createdAt: "desc" },
      select: {
        id: true,
        deviceName: true,
        platform: true,
        lastSeenAt: true,
        createdAt: true,
      },
    });

    if (existing && !replaceExisting) {
      return res.status(409).json({
        code: "DEVICE_ALREADY_LINKED",
        error:
          "This email is already linked to another device. Continue only if you want to unlink the old device and use this one instead.",
        existingDevice: {
          id: existing.id,
          deviceName: existing.deviceName,
          platform: existing.platform,
          lastSeenAt: existing.lastSeenAt,
          createdAt: existing.createdAt,
        },
      });
    }

    const now = new Date();
    if (existing && replaceExisting) {
      await prisma.$transaction([
        prisma.monitoringDevice.updateMany({
          where: { adminUserId: user.id, revokedAt: null },
          data: { revokedAt: now },
        }),
        prisma.monitoringSession.updateMany({
          where: { adminUserId: user.id, endedAt: null },
          data: { endedAt: now, lastHeartbeatAt: now },
        }),
      ]);
    }

    const settings = await getOrCreateSettings();
    const token = generateMonitoringDeviceToken();
    const tokenHash = hashMonitoringDeviceToken(token);
    const device = await prisma.monitoringDevice.create({
      data: {
        adminUserId: user.id,
        deviceName: deviceName || `${user.email} device`,
        platform,
        tokenHash,
        lastSeenAt: now,
      },
    });

    return res.status(201).json({
      data: {
        token,
        deviceId: device.id,
        email: user.email,
        name: user.name,
        enabled: settings.enabled,
        captureIntervalSeconds: settings.captureIntervalSeconds,
        idleTrackingEnabled: settings.idleTrackingEnabled ?? true,
        idleThresholdSeconds: settings.idleThresholdSeconds ?? DEFAULT_IDLE_THRESHOLD_SECONDS,
        replacedDeviceId: existing && replaceExisting ? existing.id : null,
      },
    });
  } catch (err) {
    console.error("[monitor/enroll]", err);
    return res.status(500).json({ error: "Failed to enroll device" });
  }
});

router.get("/config", requireMonitoringDevice, async (req: MonitoringDeviceRequest, res) => {
  try {
    const settings = await getOrCreateSettings();
    return res.json({
      data: {
        enabled: settings.enabled,
        captureIntervalSeconds: settings.captureIntervalSeconds,
        idleTrackingEnabled: settings.idleTrackingEnabled ?? true,
        idleThresholdSeconds: settings.idleThresholdSeconds ?? DEFAULT_IDLE_THRESHOLD_SECONDS,
        deviceId: req.monitoringDevice!.id,
      },
    });
  } catch (err) {
    console.error("[monitor/config]", err);
    return res.status(500).json({ error: "Failed to load monitoring config" });
  }
});

router.post("/heartbeat", requireMonitoringDevice, async (req: MonitoringDeviceRequest, res) => {
  try {
    const device = req.monitoringDevice!;
    const now = new Date();
    const settings = await getOrCreateSettings();
    const idle =
      (settings.idleTrackingEnabled ?? true) && Boolean(req.body?.idle);
    const openSession = await getOrOpenSession(device.id, device.adminUserId, now);
    const updated = await touchSessionHeartbeat(
      openSession.id,
      openSession.lastHeartbeatAt,
      now,
      idle,
    );
    await prisma.monitoringDevice.update({
      where: { id: device.id },
      data: { lastSeenAt: now },
    });

    return res.json({
      data: {
        sessionId: updated.id,
        startedAt: updated.startedAt,
        lastHeartbeatAt: updated.lastHeartbeatAt,
        activeMs: Number(updated.activeMs ?? 0),
        idleMs: Number(updated.idleMs ?? 0),
        idle,
      },
    });
  } catch (err) {
    console.error("[monitor/heartbeat]", err);
    return res.status(500).json({ error: "Failed to record heartbeat" });
  }
});

router.post("/session/end", requireMonitoringDevice, async (req: MonitoringDeviceRequest, res) => {
  try {
    const device = req.monitoringDevice!;
    const now = new Date();
    const settings = await getOrCreateSettings();
    const idle =
      (settings.idleTrackingEnabled ?? true) && Boolean(req.body?.idle);
    const open = await prisma.monitoringSession.findFirst({
      where: { deviceId: device.id, endedAt: null },
      orderBy: { startedAt: "desc" },
    });
    if (!open) {
      return res.json({ data: { closed: 0 } });
    }
    // Credit final awake gap, then close — do not invent time past last heartbeat on quit.
    const gapMs = Math.max(0, now.getTime() - open.lastHeartbeatAt.getTime());
    const creditMs = gapMs <= HEARTBEAT_STALE_MS ? gapMs : 0;
    await prisma.monitoringSession.update({
      where: { id: open.id },
      data: {
        endedAt: creditMs > 0 ? now : open.lastHeartbeatAt,
        lastHeartbeatAt: creditMs > 0 ? now : open.lastHeartbeatAt,
        ...(creditMs > 0
          ? idle
            ? { idleMs: { increment: BigInt(creditMs) } }
            : { activeMs: { increment: BigInt(creditMs) } }
          : {}),
      },
    });
    await prisma.monitoringDevice.update({
      where: { id: device.id },
      data: { lastSeenAt: now },
    });
    return res.json({ data: { closed: 1 } });
  } catch (err) {
    console.error("[monitor/session/end]", err);
    return res.status(500).json({ error: "Failed to end session" });
  }
});

router.post(
  "/screenshot",
  requireMonitoringDevice,
  (req, res, next) => {
    upload.single("image")(req, res, (err) => {
      if (err) {
        return res.status(400).json({ error: err.message || "Invalid screenshot upload" });
      }
      next();
    });
  },
  async (req: MonitoringDeviceRequest, res) => {
    try {
      const settings = await getOrCreateSettings();
      if (!settings.enabled) {
        return res.status(403).json({ error: "Screenshot monitoring is disabled" });
      }
      const file = req.file;
      if (!file?.buffer?.length) {
        return res.status(400).json({ error: "Screenshot image is required" });
      }

      const device = req.monitoringDevice!;
      const now = new Date();
      // Session open + lastSeen only — heartbeats own active/idle time credit.
      const session = await getOrOpenSession(device.id, device.adminUserId, now);
      await prisma.monitoringDevice.update({
        where: { id: device.id },
        data: { lastSeenAt: now },
      });

      const ext =
        path.extname(file.originalname || "").toLowerCase() ||
        (file.mimetype === "image/png" ? ".png" : file.mimetype === "image/webp" ? ".webp" : ".jpg");
      const filename = `monitoring-${device.id}-${Date.now()}-${Math.round(Math.random() * 1e9)}${ext}`;
      // Persist under uploads/ so existing /uploads middleware can serve; keep monitoring- prefix.
      await persistUploadedBuffer(file.buffer, filename, file.mimetype || "image/jpeg");
      const imageUrl = `/uploads/${filename}`;

      const width =
        typeof req.body?.width === "string" || typeof req.body?.width === "number"
          ? Number(req.body.width)
          : undefined;
      const height =
        typeof req.body?.height === "string" || typeof req.body?.height === "number"
          ? Number(req.body.height)
          : undefined;
      const capturedAtRaw = typeof req.body?.capturedAt === "string" ? req.body.capturedAt : null;
      const capturedAt = capturedAtRaw ? new Date(capturedAtRaw) : now;

      const shot = await prisma.monitoringScreenshot.create({
        data: {
          sessionId: session.id,
          deviceId: device.id,
          adminUserId: device.adminUserId,
          imageUrl,
          width: Number.isFinite(width) ? width : null,
          height: Number.isFinite(height) ? height : null,
          capturedAt: Number.isNaN(capturedAt.getTime()) ? now : capturedAt,
        },
      });

      return res.status(201).json({
        data: {
          id: shot.id,
          sessionId: session.id,
          imageUrl: shot.imageUrl,
          capturedAt: shot.capturedAt,
        },
      });
    } catch (err) {
      console.error("[monitor/screenshot]", err);
      return res.status(500).json({ error: "Failed to store screenshot" });
    }
  },
);

/** Admin: GET/PUT settings */
adminRouter.get("/settings", async (_req: AuthRequest, res) => {
  try {
    const settings = await getOrCreateSettings();
    return res.json({ data: settings });
  } catch (err) {
    console.error("[admin/monitoring/settings GET]", err);
    return res.status(500).json({ error: "Failed to load monitoring settings" });
  }
});

adminRouter.put("/settings", async (req: AuthRequest, res) => {
  try {
    const enabled =
      typeof req.body?.enabled === "boolean" ? req.body.enabled : undefined;
    let captureIntervalSeconds: number | undefined;
    if (req.body?.captureIntervalSeconds != null) {
      const n = Number(req.body.captureIntervalSeconds);
      if (!Number.isFinite(n) || n < MIN_CAPTURE_INTERVAL_SECONDS || n > MAX_CAPTURE_INTERVAL_SECONDS) {
        return res.status(400).json({
          error: `captureIntervalSeconds must be between ${MIN_CAPTURE_INTERVAL_SECONDS} and ${MAX_CAPTURE_INTERVAL_SECONDS}`,
        });
      }
      captureIntervalSeconds = Math.round(n);
    }
    const idleTrackingEnabled =
      typeof req.body?.idleTrackingEnabled === "boolean"
        ? req.body.idleTrackingEnabled
        : undefined;
    let idleThresholdSeconds: number | undefined;
    if (req.body?.idleThresholdSeconds != null) {
      const n = Number(req.body.idleThresholdSeconds);
      if (!Number.isFinite(n) || n < MIN_IDLE_THRESHOLD_SECONDS || n > MAX_IDLE_THRESHOLD_SECONDS) {
        return res.status(400).json({
          error: `idleThresholdSeconds must be between ${MIN_IDLE_THRESHOLD_SECONDS} and ${MAX_IDLE_THRESHOLD_SECONDS}`,
        });
      }
      idleThresholdSeconds = Math.round(n);
    }

    const settings = await prisma.monitoringSettings.upsert({
      where: { id: "default" },
      create: {
        id: "default",
        enabled: enabled ?? false,
        idleTrackingEnabled: idleTrackingEnabled ?? true,
        captureIntervalSeconds: captureIntervalSeconds ?? DEFAULT_CAPTURE_INTERVAL_SECONDS,
        idleThresholdSeconds: idleThresholdSeconds ?? DEFAULT_IDLE_THRESHOLD_SECONDS,
      },
      update: {
        ...(enabled !== undefined ? { enabled } : {}),
        ...(idleTrackingEnabled !== undefined ? { idleTrackingEnabled } : {}),
        ...(captureIntervalSeconds !== undefined ? { captureIntervalSeconds } : {}),
        ...(idleThresholdSeconds !== undefined ? { idleThresholdSeconds } : {}),
      },
    });
    return res.json({ data: settings });
  } catch (err) {
    console.error("[admin/monitoring/settings PUT]", err);
    return res.status(500).json({ error: "Failed to update monitoring settings" });
  }
});

adminRouter.get("/sessions", async (req: AuthRequest, res) => {
  try {
    const adminUserId = typeof req.query.adminUserId === "string" ? req.query.adminUserId : undefined;
    const from = typeof req.query.from === "string" ? new Date(req.query.from) : undefined;
    const to = typeof req.query.to === "string" ? new Date(req.query.to) : undefined;
    const take = Math.min(200, Math.max(1, Number(req.query.limit) || 50));

    const where: {
      adminUserId?: string;
      startedAt?: { gte?: Date; lte?: Date };
    } = {};
    if (adminUserId) where.adminUserId = adminUserId;
    if ((from && !Number.isNaN(from.getTime())) || (to && !Number.isNaN(to.getTime()))) {
      where.startedAt = {};
      if (from && !Number.isNaN(from.getTime())) where.startedAt.gte = from;
      if (to && !Number.isNaN(to.getTime())) where.startedAt.lte = to;
    }

    const rows = await prisma.monitoringSession.findMany({
      where,
      orderBy: { startedAt: "desc" },
      take,
      include: {
        adminUser: { select: { id: true, email: true, name: true } },
        device: {
          select: {
            id: true,
            deviceName: true,
            platform: true,
            lastSeenAt: true,
            revokedAt: true,
          },
        },
        screenshots: {
          select: { capturedAt: true },
          orderBy: { capturedAt: "asc" },
        },
        _count: { select: { screenshots: true } },
      },
    });

    return res.json({
      data: rows.map((s) => {
        const times = sessionTimeMinutes(s);
        return {
          id: s.id,
          startedAt: s.startedAt,
          lastHeartbeatAt: s.lastHeartbeatAt,
          endedAt: s.endedAt,
          onlineMinutes: times.onlineMinutes,
          activeMinutes: times.activeMinutes,
          idleMinutes: times.idleMinutes,
          screenshotCount: s._count.screenshots,
          adminUser: s.adminUser,
          device: s.device,
        };
      }),
    });
  } catch (err) {
    console.error("[admin/monitoring/sessions]", err);
    return res.status(500).json({ error: "Failed to list monitoring sessions" });
  }
});

adminRouter.get("/screenshots", async (req: AuthRequest, res) => {
  try {
    const adminUserId = typeof req.query.adminUserId === "string" ? req.query.adminUserId : undefined;
    const sessionId = typeof req.query.sessionId === "string" ? req.query.sessionId : undefined;
    const from = typeof req.query.from === "string" ? new Date(req.query.from) : undefined;
    const to = typeof req.query.to === "string" ? new Date(req.query.to) : undefined;
    const take = Math.min(200, Math.max(1, Number(req.query.limit) || 50));

    const where: {
      adminUserId?: string;
      sessionId?: string;
      capturedAt?: { gte?: Date; lte?: Date };
    } = {};
    if (adminUserId) where.adminUserId = adminUserId;
    if (sessionId) where.sessionId = sessionId;
    if ((from && !Number.isNaN(from.getTime())) || (to && !Number.isNaN(to.getTime()))) {
      where.capturedAt = {};
      if (from && !Number.isNaN(from.getTime())) where.capturedAt.gte = from;
      if (to && !Number.isNaN(to.getTime())) where.capturedAt.lte = to;
    }

    const rows = await prisma.monitoringScreenshot.findMany({
      where,
      orderBy: { capturedAt: "desc" },
      take,
      include: {
        adminUser: { select: { id: true, email: true, name: true } },
        device: { select: { id: true, deviceName: true, platform: true } },
        session: { select: { id: true, startedAt: true, endedAt: true } },
      },
    });

    return res.json({ data: rows });
  } catch (err) {
    console.error("[admin/monitoring/screenshots]", err);
    return res.status(500).json({ error: "Failed to list screenshots" });
  }
});

adminRouter.get("/devices", async (req: AuthRequest, res) => {
  try {
    const adminUserId = typeof req.query.adminUserId === "string" ? req.query.adminUserId : undefined;
    const rows = await prisma.monitoringDevice.findMany({
      where: adminUserId ? { adminUserId } : undefined,
      orderBy: { createdAt: "desc" },
      take: 200,
      include: {
        adminUser: { select: { id: true, email: true, name: true } },
        _count: { select: { sessions: true, screenshots: true } },
      },
    });
    return res.json({ data: rows });
  } catch (err) {
    console.error("[admin/monitoring/devices]", err);
    return res.status(500).json({ error: "Failed to list devices" });
  }
});

adminRouter.post("/devices/:id/revoke", async (req: AuthRequest, res) => {
  try {
    const id = req.params.id;
    const device = await prisma.monitoringDevice.findUnique({ where: { id } });
    if (!device) {
      return res.status(404).json({ error: "Device not found" });
    }
    const now = new Date();
    await prisma.$transaction([
      prisma.monitoringDevice.update({
        where: { id },
        data: { revokedAt: now },
      }),
      prisma.monitoringSession.updateMany({
        where: { deviceId: id, endedAt: null },
        data: { endedAt: now, lastHeartbeatAt: now },
      }),
    ]);
    return res.json({ data: { id, revokedAt: now } });
  } catch (err) {
    console.error("[admin/monitoring/devices/revoke]", err);
    return res.status(500).json({ error: "Failed to revoke device" });
  }
});

export const monitoringAgentRoutes = router;
export const monitoringAdminRoutes = adminRouter;
