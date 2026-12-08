import crypto from "node:crypto";
import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { prisma } from "../src/db.js";
import { runMaintenance } from "../src/services/devices.js";
import { FakeDevice, activeDeviceCount, auditActions, createCustomer, login, makeApp, resetDb } from "./helpers.js";

const app = makeApp();
const HOUR = 3600_000;

beforeEach(resetDb);

async function rewindDevice(deviceRowId: string, ms: number) {
  const at = new Date(Date.now() - ms);
  await prisma.device.update({ where: { id: deviceRowId }, data: { lastSeenAt: at } });
  await prisma.deviceSession.updateMany({
    where: { deviceId: deviceRowId, revokedAt: null },
    data: { lastHeartbeatAt: at, expiresAt: new Date(at.getTime() + 168 * HOUR) },
  });
}

const rowFor = (userId: string, deviceName: string) => prisma.device.findFirstOrThrow({ where: { userId, deviceName } });

describe("device activation and the two-device limit", () => {
  it("activates a first and second device, then rejects a third with DEVICE_LIMIT_REACHED", async () => {
    const user = await createCustomer();
    const pc1 = new FakeDevice("PC 1", "WINDOWS");
    const pc2 = new FakeDevice("PC 2", "MACOS", "ecdsa-p256");
    const pc3 = new FakeDevice("PC 3", "LINUX");

    const r1 = await pc1.activate(app, await login(app, user));
    expect(r1.status).toBe(200);
    expect(r1.body.data).toMatchObject({ devices: { active: 1, max: 2 }, license: { status: "ACTIVE" }, heartbeatIntervalSeconds: 900 });
    expect(r1.body.data.sessionToken).toEqual(expect.any(String));

    const r2 = await pc2.activate(app, await login(app, user));
    expect(r2.status).toBe(200);
    expect(r2.body.data.devices).toEqual({ active: 2, max: 2 });

    const r3 = await pc3.activate(app, await login(app, user));
    expect(r3.status).toBe(409);
    expect(r3.body.error.code).toBe("DEVICE_LIMIT_REACHED");
    expect(r3.body.error.details.activeDevices.map((d: { deviceName: string }) => d.deviceName).sort()).toEqual(["PC 1", "PC 2"]);
    expect(await activeDeviceCount(user.id)).toBe(2);
    expect(await auditActions(user.id)).toContain("DEVICE_LIMIT_REJECTED");

    // Stored data: hashed device ID, public key only.
    const row = await rowFor(user.id, "PC 1");
    expect(row.deviceIdHash).not.toContain(pc1.deviceId);
    expect(row.publicKey).toContain("BEGIN PUBLIC KEY");
    expect(row.keyAlgorithm).toBe("ed25519");
    expect((await rowFor(user.id, "PC 2")).keyAlgorithm).toBe("ecdsa-p256");
  });

  it("re-authenticates an existing device without consuming a new slot", async () => {
    const user = await createCustomer();
    const pc1 = new FakeDevice("PC 1");
    const pc2 = new FakeDevice("PC 2");
    await pc1.activate(app, await login(app, user));
    await pc2.activate(app, await login(app, user));
    const oldSession = pc1.sessionToken;

    const again = await pc1.activate(app, await login(app, user));
    expect(again.status).toBe(200);
    expect(again.body.data.devices.active).toBe(2);
    expect(pc1.sessionToken).not.toBe(oldSession);
    expect(await prisma.device.count({ where: { userId: user.id } })).toBe(2);
    expect(await auditActions(user.id)).toContain("DEVICE_LOGIN");

    // The superseded session no longer works.
    const stale = new FakeDevice("x");
    Object.assign(stale, { deviceId: pc1.deviceId, privateKey: pc1.privateKey, sessionToken: oldSession });
    expect((await stale.session(app, "heartbeat")).body.error.code).toBe("SESSION_INVALID");
  });

  it("releases the slot immediately on logout and preserves device history", async () => {
    const user = await createCustomer();
    const [pc1, pc2, pc3] = [new FakeDevice("PC 1"), new FakeDevice("PC 2"), new FakeDevice("PC 3")];
    await pc1.activate(app, await login(app, user));
    await pc2.activate(app, await login(app, user));

    const out = await pc1.session(app, "logout");
    expect(out.status).toBe(200);
    expect(out.body.data).toEqual({ loggedOut: true, devices: { active: 1, max: 2 } });
    const row = await rowFor(user.id, "PC 1");
    expect(row).toMatchObject({ status: "LOGGED_OUT", slot: null });
    expect(row.loggedOutAt).not.toBeNull();
    expect(await prisma.deviceSession.count({ where: { deviceId: row.id, revokedAt: null } })).toBe(0);
    expect((await pc1.session(app, "heartbeat")).status).toBe(401);

    expect((await pc3.activate(app, await login(app, user))).status).toBe(200);
    expect(await activeDeviceCount(user.id)).toBe(2);
    expect(await prisma.device.count({ where: { userId: user.id } })).toBe(3);

    // The logged-out PC can come back once a slot is free again.
    await pc2.session(app, "logout");
    const back = await pc1.activate(app, await login(app, user));
    expect(back.status).toBe(200);
    expect(await prisma.device.count({ where: { userId: user.id } })).toBe(3);
    expect(await auditActions(user.id)).toEqual(expect.arrayContaining(["DEVICE_LOGOUT", "DEVICE_REGISTERED"]));
  });

  it("frees a slot when the admin revokes a device", async () => {
    const user = await createCustomer();
    const [pc1, pc2, pc3] = [new FakeDevice("PC 1"), new FakeDevice("PC 2"), new FakeDevice("PC 3")];
    await pc1.activate(app, await login(app, user));
    await pc2.activate(app, await login(app, user));
    const { adminRevokeDevice } = await import("../src/services/devices.js");
    const admin = await prisma.admin.create({ data: { email: "a@b.co", passwordHash: "x" } });
    await adminRevokeDevice((await rowFor(user.id, "PC 1")).id, admin.id, null);

    expect((await pc1.session(app, "heartbeat")).status).toBe(401);
    expect((await pc2.session(app, "heartbeat")).status).toBe(200);
    expect((await pc3.activate(app, await login(app, user))).status).toBe(200);
  });

  it("never registers more than two devices under concurrent activation", async () => {
    const user = await createCustomer();
    const devices = Array.from({ length: 6 }, (_, i) => new FakeDevice(`Racer ${i}`));
    const tokens: string[] = [];
    for (let i = 0; i < devices.length; i++) tokens.push(await login(app, user));

    const results = await Promise.all(devices.map((d, i) => d.activate(app, tokens[i]!)));
    const statuses = results.map((r) => r.status).sort();
    expect(statuses.filter((s) => s === 200)).toHaveLength(2);
    expect(results.filter((r) => r.status === 409).every((r) => r.body.error.code === "DEVICE_LIMIT_REACHED")).toBe(true);
    expect(await activeDeviceCount(user.id)).toBe(2);
    const slots = (await prisma.device.findMany({ where: { userId: user.id, status: "ACTIVE" } })).map((d) => d.slot).sort();
    expect(slots).toEqual([1, 2]);
  });

  it("lets a single auth token activate only once, even concurrently", async () => {
    const user = await createCustomer();
    const token = await login(app, user);
    const results = await Promise.all([new FakeDevice("A").activate(app, token), new FakeDevice("B").activate(app, token)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 401]);
    expect(results.find((r) => r.status === 401)!.body.error.code).toBe("AUTH_TOKEN_INVALID");
    expect(await activeDeviceCount(user.id)).toBe(1);
  });

  it("rejects a duplicate slot, a missing slot, and a slot above the cap", async () => {
    const user = await createCustomer();
    await new FakeDevice("PC 1").activate(app, await login(app, user));
    await new FakeDevice("PC 2").activate(app, await login(app, user));
    const base = { userId: user.id, publicKey: "k", keyAlgorithm: "ed25519", deviceName: "rogue", platform: "WINDOWS" as const, status: "ACTIVE" as const };
    await expect(prisma.device.create({ data: { ...base, deviceIdHash: "h1", slot: 1 } })).rejects.toThrow();
    await expect(prisma.device.create({ data: { ...base, deviceIdHash: "h2", slot: 21 } })).rejects.toThrow();
    await expect(prisma.device.create({ data: { ...base, deviceIdHash: "h3", slot: null } })).rejects.toThrow();
  });
});

describe("device cryptographic verification", () => {
  it("rejects signatures from a different key, replayed challenges and private keys", async () => {
    const user = await createCustomer();
    const pc = new FakeDevice("PC");
    const token = await login(app, user);

    // Signature made with a key other than the one being registered.
    const c = await request(app).post("/api/license/challenge").send({ action: "ACTIVATE" });
    const imposter = new FakeDevice("imposter");
    imposter.deviceId = pc.deviceId;
    const bad = await request(app)
      .post("/api/license/activate-device")
      .send({ authToken: token, ...pc.identity(), challengeId: c.body.data.challengeId, signature: imposter.sign("ACTIVATE", c.body.data.challengeId, c.body.data.nonce) });
    expect(bad.status).toBe(401);
    expect(bad.body.error.code).toBe("SIGNATURE_INVALID");

    // The challenge was burned by the failed attempt.
    const replay = await request(app)
      .post("/api/license/activate-device")
      .send({ authToken: token, ...pc.identity(), challengeId: c.body.data.challengeId, signature: pc.sign("ACTIVATE", c.body.data.challengeId, c.body.data.nonce) });
    expect(replay.body.error.code).toBe("CHALLENGE_INVALID");

    // A challenge for another action cannot be used for activation.
    const hb = await request(app).post("/api/license/challenge").send({ action: "HEARTBEAT" });
    const wrongAction = await request(app)
      .post("/api/license/activate-device")
      .send({ authToken: token, ...pc.identity(), challengeId: hb.body.data.challengeId, signature: pc.sign("ACTIVATE", hb.body.data.challengeId, hb.body.data.nonce) });
    expect(wrongAction.body.error.code).toBe("CHALLENGE_INVALID");

    const priv = pc.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const leak = await request(app)
      .post("/api/license/activate-device")
      .send({ authToken: token, ...pc.identity(), publicKey: priv, ...(await pc.signed(app, "ACTIVATE")) });
    expect(leak.status).toBe(400);
    expect(leak.body.error.code).toBe("INVALID_PUBLIC_KEY");

    const rsa = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey.export({ type: "spki", format: "pem" }).toString();
    const unsupported = await request(app)
      .post("/api/license/activate-device")
      .send({ authToken: token, ...pc.identity(), publicKey: rsa, ...(await pc.signed(app, "ACTIVATE")) });
    expect(unsupported.body.error.code).toBe("INVALID_PUBLIC_KEY");

    // Token is still unspent after all these failures.
    expect((await pc.activate(app, token)).status).toBe(200);
    expect(await activeDeviceCount(user.id)).toBe(1);
  });

  it("requires a valid auth token", async () => {
    const pc = new FakeDevice("PC");
    const res = await pc.activate(app, "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.invalid-signature-here");
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe("AUTH_TOKEN_INVALID");
  });

  it("rejects a known device ID presented with a different key", async () => {
    const user = await createCustomer();
    const pc = new FakeDevice("PC");
    await pc.activate(app, await login(app, user));
    await pc.session(app, "logout");
    pc.regenerateKey();
    const res = await pc.activate(app, await login(app, user));
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("DEVICE_KEY_MISMATCH");
  });

  it("rejects session calls signed by the wrong device", async () => {
    const user = await createCustomer();
    const pc = new FakeDevice("PC");
    await pc.activate(app, await login(app, user));
    const thief = new FakeDevice("thief");
    thief.sessionToken = pc.sessionToken;
    thief.deviceId = pc.deviceId;
    const res = await thief.session(app, "heartbeat");
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe("SIGNATURE_INVALID");
  });
});

describe("heartbeat, status and stale sessions", () => {
  it("records heartbeats and reports license status", async () => {
    const user = await createCustomer();
    const pc = new FakeDevice("PC");
    await pc.activate(app, await login(app, user));
    const row = await rowFor(user.id, "PC");
    await rewindDevice(row.id, 10 * 60_000);

    const hb = await pc.session(app, "heartbeat");
    expect(hb.status).toBe(200);
    expect(hb.body.data).toMatchObject({ nextHeartbeatInSeconds: 900, license: { status: "ACTIVE", eligible: true }, devices: { active: 1, max: 2 } });
    expect((await rowFor(user.id, "PC")).lastSeenAt.getTime()).toBeGreaterThan(Date.now() - 5000);

    const st = await pc.session(app, "status");
    expect(st.status).toBe(200);
    expect(st.body.data).toMatchObject({ licensed: true, reason: null, user: { email: user.email }, device: { deviceName: "PC", status: "ACTIVE" } });
  });

  it("reports suspended licenses on heartbeat/status without releasing the device", async () => {
    const user = await createCustomer();
    const pc = new FakeDevice("PC");
    await pc.activate(app, await login(app, user));
    await prisma.user.update({ where: { id: user.id }, data: { licenseStatus: "SUSPENDED" } });

    const hb = await pc.session(app, "heartbeat");
    expect(hb.status).toBe(403);
    expect(hb.body.error).toMatchObject({ code: "LICENSE_INACTIVE", details: { reason: "LICENSE_SUSPENDED" } });
    const st = await pc.session(app, "status");
    expect(st.body.data).toMatchObject({ licensed: false, reason: "LICENSE_SUSPENDED" });
    expect(await activeDeviceCount(user.id)).toBe(1);

    await prisma.user.update({ where: { id: user.id }, data: { licenseStatus: "ACTIVE" } });
    expect((await pc.session(app, "heartbeat")).status).toBe(200);
  });

  it("does not release a slot after a single (or a few) missed heartbeats", async () => {
    const user = await createCustomer();
    const pc = new FakeDevice("PC");
    await pc.activate(app, await login(app, user));
    const row = await rowFor(user.id, "PC");
    await rewindDevice(row.id, 3 * 900_000); // missed two heartbeats

    expect((await runMaintenance()).releasedStaleDevices).toBe(0);
    expect((await rowFor(user.id, "PC")).status).toBe("ACTIVE");
    expect((await pc.session(app, "heartbeat")).status).toBe(200);
  });

  it("releases stale devices (crash / power loss / forgotten logout) after the stale timeout", async () => {
    const user = await createCustomer();
    const [pc1, pc2, pc3] = [new FakeDevice("PC 1"), new FakeDevice("PC 2"), new FakeDevice("PC 3")];
    await pc1.activate(app, await login(app, user));
    await pc2.activate(app, await login(app, user));
    await rewindDevice((await rowFor(user.id, "PC 1")).id, 169 * HOUR);

    expect((await runMaintenance()).releasedStaleDevices).toBe(1);
    const row = await rowFor(user.id, "PC 1");
    expect(row).toMatchObject({ status: "LOGGED_OUT", slot: null });
    expect(await auditActions(user.id)).toContain("DEVICE_SESSION_EXPIRED");

    const hb = await pc1.session(app, "heartbeat");
    expect(hb.status).toBe(401);
    expect(hb.body.error.code).toBe("SESSION_INVALID");
    expect((await pc3.activate(app, await login(app, user))).status).toBe(200);

    // The crashed PC can sign in again with OTP once a slot is free.
    await pc3.session(app, "logout");
    expect((await pc1.activate(app, await login(app, user))).status).toBe(200);
  });

  it("releases a stale slot lazily during activation even if the sweeper has not run", async () => {
    const user = await createCustomer();
    const [pc1, pc2, pc3] = [new FakeDevice("PC 1"), new FakeDevice("PC 2"), new FakeDevice("PC 3")];
    await pc1.activate(app, await login(app, user));
    await pc2.activate(app, await login(app, user));
    await rewindDevice((await rowFor(user.id, "PC 2")).id, 200 * HOUR);
    expect((await pc3.activate(app, await login(app, user))).status).toBe(200);
    expect((await rowFor(user.id, "PC 2")).status).toBe("LOGGED_OUT");
    expect(await activeDeviceCount(user.id)).toBe(2);
  });

  it("returns SESSION_EXPIRED when a long-offline device returns before the sweeper", async () => {
    const user = await createCustomer();
    const pc = new FakeDevice("PC");
    await pc.activate(app, await login(app, user));
    await rewindDevice((await rowFor(user.id, "PC")).id, 170 * HOUR);
    const hb = await pc.session(app, "heartbeat");
    expect(hb.status).toBe(401);
    expect(hb.body.error.code).toBe("SESSION_EXPIRED");
    expect((await rowFor(user.id, "PC")).status).toBe("LOGGED_OUT");
  });
});

describe("this PC was reset", () => {
  it("signs in when the stored device id matches and refuses a different PC", async () => {
    const user = await createCustomer();
    const pc = new FakeDevice("PC");
    pc.macAddress = "aa:bb:cc:dd:ee:01";
    await pc.activate(app, await login(app, user));
    await pc.session(app, "logout");

    const again = await pc.resetPc(app, await login(app, user, "RECOVERY"));
    expect(again.status).toBe(200);
    expect(again.body.data.devices.active).toBe(1);
    expect(await prisma.device.count({ where: { userId: user.id } })).toBe(1);

    const other = new FakeDevice("Other");
    other.macAddress = "aa:bb:cc:dd:ee:99";
    const refused = await other.resetPc(app, await login(app, user, "RECOVERY"));
    expect(refused.status).toBe(403);
    expect(refused.body.error.code).toBe("PC_NOT_RECOGNIZED");
    expect(await activeDeviceCount(user.id)).toBe(1);
  });

  it("signs in a rebuilt installation when the MAC address matches", async () => {
    const user = await createCustomer();
    const pc = new FakeDevice("PC");
    pc.macAddress = "aa:bb:cc:dd:ee:02";
    await pc.activate(app, await login(app, user));

    const rebuilt = new FakeDevice("PC");
    rebuilt.macAddress = "aa:bb:cc:dd:ee:02";
    rebuilt.regenerateKey();
    const res = await rebuilt.resetPc(app, await login(app, user, "RECOVERY"));
    expect(res.status).toBe(200);
    expect(await prisma.device.count({ where: { userId: user.id } })).toBe(1);
    expect((await rowFor(user.id, "PC")).publicKey.trim()).toBe(rebuilt.publicKeyPem.trim());
    expect(await activeDeviceCount(user.id)).toBe(1);
  });
});
