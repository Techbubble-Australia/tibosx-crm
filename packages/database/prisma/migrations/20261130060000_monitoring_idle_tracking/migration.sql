-- Idle threshold for agent (seconds without mouse/keyboard).
ALTER TABLE "MonitoringSettings" ADD COLUMN "idleThresholdSeconds" INTEGER NOT NULL DEFAULT 60;

-- Credited idle time while the device is awake but without input.
ALTER TABLE "MonitoringSession" ADD COLUMN "idleMs" BIGINT NOT NULL DEFAULT 0;
