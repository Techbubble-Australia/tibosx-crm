-- Allow admins to disable idle time recording (all awake time counts as active).
ALTER TABLE "MonitoringSettings" ADD COLUMN "idleTrackingEnabled" BOOLEAN NOT NULL DEFAULT true;
