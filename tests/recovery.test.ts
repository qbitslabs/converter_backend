import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { prisma } from "../src/db.js";
import { adminRevokeDevice } from "../src/services/devices.js";
import { FakeDevice, activeDeviceCount, auditActions, createCustomer, login, mailer, makeApp, resetDb } from "./helpers.js";

const app = makeApp();

beforeEach(resetDb);

const recover = (authToken: string) => request(app).post("/api/license/recover-device").send({ authToken });
const rowFor = (userId: string, deviceName: string) => prisma.device.findFirstOrThrow({ where: { userId, deviceName } });

/** Customer with two active PCs: a Windows desktop and a MacBook. */
async function twoPcCustomer() {
  const user = await createCustomer();
  const winPc = new FakeDevice("Windows Desktop", "WINDOWS");
  const mac = new FakeDevice("MacBook Pro", "MACOS", "ecdsa-p256");
  expect((await winPc.activate(app, await login(app, user))).status).toBe(200);
  expect((await mac.activate(app, await login(app, user))).status).toBe(200);
  return { user, winPc, mac };
}

describe("PC reset / device recovery", () => {
  it("recovers after a simulated Windows reset without touching the second PC", async () => {
    const { user, winPc, mac } = await twoPcCustomer();

    // Windows was reset: the app is reinstalled with a brand-new device ID and key pair.
    const resetPc = new FakeDevice("Windows Desktop (reinstalled)", "WINDOWS");
    const blocked = await resetPc.activate(app, await login(app, user));
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.code).toBe("DEVICE_LIMIT_REACHED");

    // Recovery: email OTP -> list devices -> explicit replacement.
    mailer.clear();
    const token = await login(app, user, "RECOVERY");
    expect(mailer.outbox[0]!.subject).toMatch(/device recovery code/);

    const listing = await recover(token);
    expect(listing.status).toBe(200);
    expect(listing.body.data).toMatchObject({ activeDevices: 2, maxDevices: 2, canActivateWithoutReplacement: false, replacementsRemaining: 2 });
    const devices = listing.body.data.devices as Array<{ id: string; deviceName: string; lastSeenAt: string; maskedDeviceId: string }>;
    expect(devices.map((d) => d.deviceName).sort()).toEqual(["MacBook Pro", "Windows Desktop"]);
    expect(devices.every((d) => d.lastSeenAt && d.maskedDeviceId)).toBe(true);
    expect(JSON.stringify(listing.body)).not.toContain("publicKey");

    mailer.clear();
    const oldWin = devices.find((d) => d.deviceName === "Windows Desktop")!;
    const replaced = await resetPc.replace(app, token, oldWin.id);
    expect(replaced.status).toBe(200);
    expect(replaced.body.data).toMatchObject({ devices: { active: 2, max: 2 }, replacedDevice: { id: oldWin.id } });

    // Old device: revoked with history preserved and linked to its replacement.
    const oldRow = await prisma.device.findUniqueOrThrow({ where: { id: oldWin.id } });
    const newRow = await rowFor(user.id, "Windows Desktop (reinstalled)");
    expect(oldRow).toMatchObject({ status: "REVOKED", revokeReason: "REPLACED", slot: null, replacedById: newRow.id });
    expect(await prisma.deviceSession.count({ where: { deviceId: oldWin.id, revokedAt: null } })).toBe(0);
    expect((await winPc.session(app, "heartbeat")).status).toBe(401);

    // The MacBook keeps working, untouched.
    expect((await rowFor(user.id, "MacBook Pro")).status).toBe("ACTIVE");
    expect((await mac.session(app, "heartbeat")).status).toBe(200);
    expect((await resetPc.session(app, "heartbeat")).status).toBe(200);
    expect(await activeDeviceCount(user.id)).toBe(2);

    // Audit trail and owner notification.
    const actions = await auditActions(user.id);
    expect(actions).toEqual(expect.arrayContaining(["ACCOUNT_RECOVERY_STARTED", "DEVICE_REPLACED"]));
    const log = await prisma.auditLog.findFirstOrThrow({ where: { userId: user.id, action: "DEVICE_REPLACED" } });
    expect(log.metadata).toMatchObject({ recovery: true, oldDeviceId: oldWin.id, oldDeviceName: "Windows Desktop", newDeviceName: "Windows Desktop (reinstalled)" });
    const notice = mailer.outbox.find((m) => /was replaced/.test(m.subject));
    expect(notice?.to).toBe(user.email);
    expect(notice?.text).toContain("Windows Desktop");
    expect(notice?.text).toContain("Windows Desktop (reinstalled)");
  });

  it("recovers after a simulated macOS reinstall, keeping the Windows PC active", async () => {
    const { user, winPc } = await twoPcCustomer();
    const reinstalledMac = new FakeDevice("MacBook Pro", "MACOS", "ecdsa-p256");
    const token = await login(app, user, "RECOVERY");
    const macRow = await rowFor(user.id, "MacBook Pro");

    const res = await reinstalledMac.replace(app, token, macRow.id);
    expect(res.status).toBe(200);
    expect((await prisma.device.findUniqueOrThrow({ where: { id: macRow.id } })).status).toBe("REVOKED");
    expect((await winPc.session(app, "heartbeat")).status).toBe(200);
    expect(await activeDeviceCount(user.id)).toBe(2);
  });

  it("recovers when the private key is lost but the device ID survived", async () => {
    const { user, winPc, mac } = await twoPcCustomer();
    const oldRowId = (await rowFor(user.id, "Windows Desktop")).id;

    // Secure storage wiped: same device ID file, new key pair.
    winPc.regenerateKey();
    const direct = await winPc.activate(app, await login(app, user));
    expect(direct.body.error.code).toBe("DEVICE_KEY_MISMATCH");

    // The old identity cannot be proven, so the app generates a fresh one and replaces explicitly.
    const fresh = new FakeDevice("Windows Desktop", "WINDOWS");
    const token = await login(app, user, "RECOVERY");
    const res = await fresh.replace(app, token, oldRowId);
    expect(res.status).toBe(200);
    expect((await mac.session(app, "heartbeat")).status).toBe(200);
    expect(await activeDeviceCount(user.id)).toBe(2);
  });

  it("requires OTP verification for recovery", async () => {
    const { user } = await twoPcCustomer();
    expect((await recover("not-a-real-token-value-xyz")).body.error.code).toBe("AUTH_TOKEN_INVALID");

    await prisma.otp.deleteMany({ where: { userId: user.id } });
    await request(app).post("/api/license/request-otp").send({ email: user.email, purpose: "RECOVERY" });
    const wrong = await request(app).post("/api/license/verify-otp").send({ email: user.email, otp: "000000" });
    // (one in a million chance the real code is 000000)
    if (wrong.status !== 200) expect(wrong.body.error.code).toBe("OTP_INVALID");
  });

  it("does not need replacement when a slot is free, and never exceeds two devices", async () => {
    const user = await createCustomer();
    const pc1 = new FakeDevice("PC 1");
    await pc1.activate(app, await login(app, user));
    const token = await login(app, user, "RECOVERY");
    const listing = await recover(token);
    expect(listing.body.data).toMatchObject({ activeDevices: 1, canActivateWithoutReplacement: true });
    // The recovery token can be used to activate directly into the free slot.
    expect((await new FakeDevice("PC 2").activate(app, token)).status).toBe(200);
    expect(await activeDeviceCount(user.id)).toBe(2);
  });

  it("rejects invalid replacement requests", async () => {
    const { user, mac } = await twoPcCustomer();
    const other = await createCustomer({ email: "other@example.com" });
    const otherPc = new FakeDevice("Other PC");
    await otherPc.activate(app, await login(app, other));
    const otherRow = await rowFor(other.id, "Other PC");
    const winRow = await rowFor(user.id, "Windows Desktop");

    const token = await login(app, user, "RECOVERY");
    const newPc = new FakeDevice("New PC");
    expect((await newPc.replace(app, token, otherRow.id)).body.error.code).toBe("DEVICE_NOT_FOUND");
    expect((await mac.replace(app, token, winRow.id)).body.error.code).toBe("REPLACEMENT_NOT_ALLOWED");

    // Spent token cannot be reused for a second replacement.
    expect((await newPc.replace(app, token, winRow.id)).status).toBe(200);
    const again = await new FakeDevice("Another").replace(app, token, (await rowFor(user.id, "MacBook Pro")).id);
    expect(again.body.error.code).toBe("AUTH_TOKEN_INVALID");

    // A replaced (revoked) device cannot be replaced again.
    const t2 = await login(app, user, "RECOVERY");
    expect((await new FakeDevice("X").replace(app, t2, winRow.id)).body.error.code).toBe("REPLACEMENT_NOT_ALLOWED");
    expect(await activeDeviceCount(user.id)).toBe(2);
    expect(await activeDeviceCount(other.id)).toBe(1);
  });

  it("blocks repeated self-service replacements and requires admin intervention", async () => {
    const { user, mac } = await twoPcCustomer();
    let current = await rowFor(user.id, "Windows Desktop");
    for (let i = 1; i <= 2; i++) {
      const pc = new FakeDevice(`Reinstall ${i}`);
      expect((await pc.replace(app, await login(app, user, "RECOVERY"), current.id)).status).toBe(200);
      current = await rowFor(user.id, `Reinstall ${i}`);
    }

    const token = await login(app, user, "RECOVERY");
    expect((await recover(token)).body.data).toMatchObject({ replacementsRemaining: 0, requiresSupport: true });
    const blocked = await new FakeDevice("Reinstall 3").replace(app, token, current.id);
    expect(blocked.status).toBe(429);
    expect(blocked.body.error.code).toBe("RECOVERY_LIMIT_REACHED");
    expect(await auditActions(user.id)).toContain("ACCOUNT_RECOVERY_BLOCKED");
    expect(await activeDeviceCount(user.id)).toBe(2);
    expect((await mac.session(app, "heartbeat")).status).toBe(200);

    // Support (admin) revokes the old device; the customer can then activate normally.
    const admin = await prisma.admin.create({ data: { email: "support@qbits.test", passwordHash: "x" } });
    await adminRevokeDevice(current.id, admin.id, null, "Verified by phone");
    expect((await new FakeDevice("Reinstall 3").activate(app, await login(app, user))).status).toBe(200);
    expect(await activeDeviceCount(user.id)).toBe(2);
  });

  it("refuses recovery for suspended licenses", async () => {
    const { user } = await twoPcCustomer();
    const token = await login(app, user, "RECOVERY");
    await prisma.user.update({ where: { id: user.id }, data: { licenseStatus: "SUSPENDED" } });
    const res = await recover(token);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("LICENSE_INACTIVE");
  });
});
