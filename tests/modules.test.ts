import crypto from "node:crypto";
import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { prisma } from "../src/db.js";
import { FakeDevice, adminAgent, createAdmin, createCustomer, lastOtpFor, login, makeApp, resetDb, withSignupOtp } from "./helpers.js";

const app = makeApp();
const SECRET = "test-razorpay-webhook-secret";
const XHR = { "X-Requested-With": "XMLHttpRequest" };

const CORE_ONLY = { core: true, image: true, pdf: true, document: true, music: false, video: false };
const IMAGE_ONLY = { core: true, image: true, pdf: false, document: false, music: false, video: false };

function sendWebhook(body: unknown) {
  const raw = JSON.stringify(body);
  const sig = crypto.createHmac("sha256", SECRET).update(raw).digest("hex");
  return request(app).post("/api/webhooks/razorpay").set("Content-Type", "application/json").set("X-Razorpay-Signature", sig).send(raw);
}

function captured(id: string, amountPaise: number, extra: Record<string, unknown> = {}) {
  return {
    entity: "event",
    event: "payment.captured",
    payload: {
      payment: {
        entity: {
          id,
          amount: amountPaise,
          currency: "INR",
          status: "captured",
          order_id: extra.order_id ?? `order_${id}`,
          method: "upi",
          email: extra.email ?? "",
          notes: extra.notes ?? [],
          created_at: 1765000000,
        },
      },
    },
  };
}

async function checkout(body: Record<string, unknown>) {
  const res = await request(app).post("/api/public/checkout").send(body);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.data as { checkoutOrderId: string; razorpayOrderId: string; amountPaise: number; email: string };
}

async function payCheckout(order: { razorpayOrderId: string; amountPaise: number; email: string }, payId: string) {
  const res = await sendWebhook(captured(payId, order.amountPaise, { email: order.email, order_id: order.razorpayOrderId }));
  expect(res.status).toBe(200);
  expect(res.body.data.result).toBe("applied");
}

async function licenseModules(email: string) {
  const user = await prisma.user.findUniqueOrThrow({ where: { email } });
  const token = await login(app, user);
  const pc = new FakeDevice("Module PC");
  const activated = await pc.activate(app, token);
  expect(activated.status).toBe(200);
  const status = await pc.session(app, "status");
  const heartbeat = await pc.session(app, "heartbeat");
  return { user, pc, activated, status, heartbeat };
}

function buyer(email: string, name = "Buyer") {
  return { name, phone: "+91 98765 40000", email };
}

beforeEach(resetDb);

describe("module catalog and checkout", () => {
  it("lists the Core bundle, split suites, Music, Video, included devices, and extra-device pricing", async () => {
    const res = await request(app).get("/api/public/products");
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.data.includedDevices).toBe(1);
    expect(res.body.data.products.map((p: { id: string; amount: number }) => [p.id, p.amount])).toEqual([
      ["full", 6499],
      ["core", 3999],
      ["image", 1500],
      ["pdf", 1500],
      ["document", 1500],
      ["media", 2499],
      ["music", 1500],
      ["video", 1500],
    ]);
    expect(res.body.data.extraDevice.amount).toBe(500);
  });

  it("sells Music without a Core suite, and still refuses extra devices until a Core suite is active", async () => {
    const musicOnly = await request(app).post("/api/public/checkout").send({
      ...buyer("asha@example.com", "Asha Rao"),
      modules: ["music"],
      extraDevices: 0,
    });
    expect(musicOnly.status).toBe(201);
    expect(musicOnly.body.data.amountPaise).toBe(150000);

    const devicesOnly = await request(app).post("/api/public/checkout").send({
      ...buyer("asha@example.com", "Asha Rao"),
      modules: [],
      extraDevices: 1,
    });
    expect(devicesOnly.status).toBe(409);
  });
});

describe("paid entitlements", () => {
  it("buying the Core bundle returns all three suites and leaves Music and Video false", async () => {
    const order = await checkout({ ...buyer("core@example.com", "Core Buyer"), modules: ["core"], extraDevices: 0 });
    expect(order.amountPaise).toBe(399900);
    await payCheckout(order, "pay_CORE1");

    const { activated, status, heartbeat } = await licenseModules("core@example.com");
    expect(activated.body.data.modules).toEqual(CORE_ONLY);
    expect(status.body.data.modules).toEqual(CORE_ONLY);
    expect(heartbeat.body.data.modules).toEqual(CORE_ONLY);
    expect(status.body.data.license.expiresAt).toBeNull();
    expect(status.body.data.license.status).toBe("ACTIVE");
    expect(status.body.data.devices).toEqual({ active: 1, max: 1 });
    expect(heartbeat.body.data.license.eligible).toBe(true);
    expect(heartbeat.body.data.devices).toEqual({ active: 1, max: 1 });
    expect(heartbeat.body.data.nextHeartbeatInSeconds).toEqual(expect.any(Number));
  });

  it("buying only Image returns core and image true", async () => {
    const order = await checkout({ ...buyer("image@example.com", "Image Buyer"), modules: ["image"], extraDevices: 0 });
    expect(order.amountPaise).toBe(150000);
    await payCheckout(order, "pay_IMAGE1");

    const { status } = await licenseModules("image@example.com");
    expect(status.body.data.modules).toEqual(IMAGE_ONLY);
  });

  it("buying only PDF returns pdf true and leaves image and document false", async () => {
    const order = await checkout({ ...buyer("pdf@example.com", "PDF Buyer"), modules: ["pdf"], extraDevices: 0 });
    expect(order.amountPaise).toBe(150000);
    await payCheckout(order, "pay_PDF1");

    const { status } = await licenseModules("pdf@example.com");
    expect(status.body.data.modules).toEqual({ core: true, image: false, pdf: true, document: false, music: false, video: false });
  });

  it("buying only Document returns document true and leaves image and pdf false", async () => {
    const order = await checkout({ ...buyer("doc@example.com", "Doc Buyer"), modules: ["document"], extraDevices: 0 });
    expect(order.amountPaise).toBe(150000);
    await payCheckout(order, "pay_DOC1");

    const { status } = await licenseModules("doc@example.com");
    expect(status.body.data.modules).toEqual({ core: true, image: false, pdf: false, document: true, music: false, video: false });
  });

  it("buying the full pack returns every module", async () => {
    const order = await checkout({ ...buyer("full@example.com", "Full Buyer"), modules: ["full"], extraDevices: 0 });
    expect(order.amountPaise).toBe(649900);
    await payCheckout(order, "pay_FULL1");
    const { status } = await licenseModules("full@example.com");
    expect(status.body.data.modules).toEqual({ core: true, image: true, pdf: true, document: true, music: true, video: true });
  });

  it("buying the Music and Video bundle after Core grants both add-ons", async () => {
    const core = await checkout({ ...buyer("media@example.com", "Media Buyer"), modules: ["core"], extraDevices: 0 });
    await payCheckout(core, "pay_CORE_MEDIA");
    const media = await checkout({ ...buyer("media@example.com", "Media Buyer"), modules: ["media"], extraDevices: 0 });
    expect(media.amountPaise).toBe(249900);
    await payCheckout(media, "pay_MEDIA1");
    const { status } = await licenseModules("media@example.com");
    expect(status.body.data.modules).toEqual({ core: true, image: true, pdf: true, document: true, music: true, video: true });
  });

  it("buying all three suites separately costs ₹1,500 each", async () => {
    const order = await checkout({
      ...buyer("suites@example.com", "Suite Buyer"),
      modules: ["image", "pdf", "document"],
      extraDevices: 0,
    });
    expect(order.amountPaise).toBe(450000);
    await payCheckout(order, "pay_SUITES1");

    const { status } = await licenseModules("suites@example.com");
    expect(status.body.data.modules).toEqual(CORE_ONLY);
  });

  it("buying Music alone returns music true and leaves Core suites false", async () => {
    const order = await checkout({ ...buyer("music.only@example.com", "Music Only"), modules: ["music"], extraDevices: 0 });
    expect(order.amountPaise).toBe(150000);
    await payCheckout(order, "pay_MUSIC_ONLY");

    const { status, heartbeat } = await licenseModules("music.only@example.com");
    expect(status.body.data.modules).toEqual({ core: false, image: false, pdf: false, document: false, music: true, video: false });
    expect(heartbeat.body.data.modules.music).toBe(true);
    expect(heartbeat.body.data.modules.core).toBe(false);
  });

  it("buying Music after any core suite returns music: true", async () => {
    const image = await checkout({ ...buyer("addon@example.com", "Add On"), modules: ["image"], extraDevices: 0 });
    await payCheckout(image, "pay_IMAGE2");

    const music = await checkout({ ...buyer("addon@example.com", "Add On"), modules: ["music"], extraDevices: 0 });
    expect(music.amountPaise).toBe(150000);
    await payCheckout(music, "pay_MUSIC1");

    const { status } = await licenseModules("addon@example.com");
    expect(status.body.data.modules).toEqual({ core: true, image: true, pdf: false, document: false, music: true, video: false });
  });

  it("buying Video after any core suite returns video: true", async () => {
    const pdf = await checkout({ ...buyer("video@example.com", "Video Buyer"), modules: ["pdf"], extraDevices: 0 });
    await payCheckout(pdf, "pay_PDF2");
    const video = await checkout({ ...buyer("video@example.com", "Video Buyer"), modules: ["video"], extraDevices: 0 });
    await payCheckout(video, "pay_VIDEO1");

    const { heartbeat } = await licenseModules("video@example.com");
    expect(heartbeat.body.data.modules).toEqual({ core: true, image: false, pdf: true, document: false, music: false, video: true });
  });

  it("an extra device purchase increases the allowed device count by 1", async () => {
    const order = await checkout({
      ...buyer("seats@example.com", "Seat Buyer"),
      modules: ["document"],
      extraDevices: 1,
    });
    expect(order.amountPaise).toBe(200000);
    await payCheckout(order, "pay_SEAT1");

    const user = await prisma.user.findUniqueOrThrow({ where: { email: "seats@example.com" } });
    expect(user.maxDevices).toBe(2);
    expect(user.extraDevices).toBe(1);

    const token = await login(app, user);
    const pcs = [new FakeDevice("A"), new FakeDevice("B"), new FakeDevice("C")];
    expect((await pcs[0]!.activate(app, token)).status).toBe(200);
    const second = await pcs[1]!.activate(app, await login(app, user));
    expect(second.status).toBe(200);
    expect(second.body.data.devices).toEqual({ active: 2, max: 2 });
    expect(second.body.data.modules.document).toBe(true);
    expect(second.body.data.license.expiresAt).toBeNull();
    const third = await pcs[2]!.activate(app, await login(app, user));
    expect(third.status).toBe(409);
  });

  it("a refund returns the matching module flag as false on the next status or heartbeat", async () => {
    const image = await checkout({ ...buyer("refund@example.com", "Refund Buyer"), modules: ["image"], extraDevices: 0 });
    await payCheckout(image, "pay_IMAGE3");
    const music = await checkout({ ...buyer("refund@example.com", "Refund Buyer"), modules: ["music"], extraDevices: 0 });
    await payCheckout(music, "pay_MUSIC2");

    const { pc, status } = await licenseModules("refund@example.com");
    expect(status.body.data.modules.music).toBe(true);

    const refund = {
      entity: "event",
      event: "refund.processed",
      payload: {
        refund: { entity: { id: "rfnd_music", payment_id: "pay_MUSIC2", amount: 150000 } },
        payment: { entity: { id: "pay_MUSIC2", amount: 150000, amount_refunded: 150000 } },
      },
    };
    expect((await sendWebhook(refund)).body.data.result).toBe("refunded");

    const nextStatus = await pc.session(app, "status");
    const nextBeat = await pc.session(app, "heartbeat");
    expect(nextStatus.body.data.modules).toEqual(IMAGE_ONLY);
    expect(nextBeat.body.data.modules).toEqual(IMAGE_ONLY);
  });

  it("a revoked Image, PDF, Document, Music, or Video suite returns that flag as false", async () => {
    await createAdmin();
    const order = await checkout({
      ...buyer("revoke@example.com", "Revoke Buyer"),
      modules: ["core", "music", "video"],
      extraDevices: 0,
    });
    await payCheckout(order, "pay_REVOKE1");
    const { user, pc } = await licenseModules("revoke@example.com");
    const agent = await adminAgent(app);

    const revoked = await agent.patch(`/api/admin/users/${user.id}/modules`).set(XHR).send({
      image: false,
      pdf: true,
      document: true,
      music: false,
      video: true,
    });
    expect(revoked.status, JSON.stringify(revoked.body)).toBe(200);

    const nextStatus = await pc.session(app, "status");
    const nextBeat = await pc.session(app, "heartbeat");
    expect(nextStatus.body.data.modules).toEqual({ core: true, image: false, pdf: true, document: true, music: false, video: true });
    expect(nextBeat.body.data.modules.image).toBe(false);
    expect(nextBeat.body.data.modules.music).toBe(false);
  });

  it("admin create-user can grant only Image and keep the other suites false", async () => {
    await createAdmin();
    const agent = await adminAgent(app);
    const created = await agent.post("/api/admin/users").set(XHR).send(
      await withSignupOtp(agent, {
        name: "Image Admin",
        phone: "+91 98765 41111",
        email: "image.admin@example.com",
        userType: "BUSINESS",
        paymentDone: true,
        paymentValue: 1500,
        maxDevices: 3,
        modules: ["image"],
      }),
    );
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.data.user.modules).toEqual(IMAGE_ONLY);
    expect(created.body.data.user.maxDevices).toBe(3);
    expect(created.body.data.user.extraDevices).toBe(2);
  });

  it("admin create-user can grant only Music without a Core suite", async () => {
    await createAdmin();
    const agent = await adminAgent(app);
    const created = await agent.post("/api/admin/users").set(XHR).send(
      await withSignupOtp(agent, {
        name: "Music Admin",
        phone: "+91 98765 42222",
        email: "music.admin@example.com",
        userType: "BUSINESS",
        paymentDone: true,
        paymentValue: 1500,
        modules: ["music"],
      }),
    );
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.data.user.modules).toEqual({ core: false, image: false, pdf: false, document: false, music: true, video: false });
  });

  it("migrates a previously paid license to Core, Image, PDF, and Document without unpaid add-ons", async () => {
    const user = await createCustomer({
      email: "legacy@example.com",
      moduleCore: false,
      moduleImage: false,
      modulePdf: false,
      moduleDocument: false,
      moduleMusic: false,
      moduleVideo: false,
    });
    await prisma.user.update({
      where: { id: user.id },
      data: { moduleCore: true, moduleImage: true, modulePdf: true, moduleDocument: true },
    });
    const { status } = await licenseModules("legacy@example.com");
    expect(status.body.data.modules).toEqual(CORE_ONLY);
  });
});

describe("account page data", () => {
  it("shows purchased modules after OTP sign-in with the license email", async () => {
    const order = await checkout({ ...buyer("account@example.com", "Account User"), modules: ["image"], extraDevices: 0 });
    await payCheckout(order, "pay_IMAGE4");

    const requested = await request(app).post("/api/public/account/request-otp").send({ email: "account@example.com" });
    expect(requested.status).toBe(200);
    const verified = await request(app).post("/api/public/account/verify-otp").send({ email: "account@example.com", otp: lastOtpFor("account@example.com") });
    expect(verified.status).toBe(200);
    expect(verified.body.data.account.modules).toEqual(IMAGE_ONLY);
    expect(verified.body.data.account.available).toMatchObject({ pdf: true, document: true, music: true, video: true, extraDevice: true });
    expect(verified.body.data.account.license.expiresAt).toBeNull();
    expect(verified.body.data.account.devices.max).toBe(1);

    const account = await request(app).get("/api/public/account").set("Authorization", `Bearer ${verified.body.data.accountToken}`);
    expect(account.status).toBe(200);
    expect(account.body.data.email).toBe("account@example.com");
    expect(account.body.data.license.status).toBe("ACTIVE");
    expect(account.body.data.modules.image).toBe(true);
  });
});
