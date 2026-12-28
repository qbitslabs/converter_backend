import ExcelJS from "exceljs";
import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { prisma } from "../src/db.js";
import { adminAgent, createAdmin, createCustomer, makeApp, resetDb, withSignupOtp } from "./helpers.js";

const app = makeApp();
const XHR = { "X-Requested-With": "XMLHttpRequest" };

function binary(res: request.Response, cb: (err: Error | null, body: Buffer) => void) {
  const chunks: Buffer[] = [];
  res.on("data", (c: Buffer) => chunks.push(c));
  res.on("end", () => cb(null, Buffer.concat(chunks)));
}

async function download(agent: Awaited<ReturnType<typeof adminAgent>>, path: string) {
  const res = await agent.get(path).buffer(true).parse(binary);
  return res;
}

async function sheetRows(buf: Buffer) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf as unknown as ArrayBuffer);
  const ws = wb.worksheets[0]!;
  const rows: unknown[][] = [];
  ws.eachRow((row) => rows.push((row.values as unknown[]).slice(1)));
  return { name: ws.name, header: rows[0] as string[], data: rows.slice(1) };
}

beforeEach(async () => {
  await resetDb();
  await createAdmin();
});

describe("Excel export", () => {
  it("exports all users matching the filters (not just one page) as a real .xlsx", async () => {
    const agent = await adminAgent(app);
    for (let i = 0; i < 25; i++) await createCustomer({ paymentTransactionId: `TXN-${i}` });
    await createCustomer({ name: "Unpaid Person", email: "unpaid@example.com", paymentDone: false, paymentValue: "0", licenseStatus: "SUSPENDED" });

    const res = await download(agent, "/api/admin/export/users?pageSize=5&page=3");
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toContain("spreadsheetml.sheet");
    expect(res.headers["content-disposition"]).toMatch(/attachment; filename="qbits-users-\d{4}-\d{2}-\d{2}\.xlsx"/);
    expect(res.headers["x-export-rows"]).toBe("26");

    const sheet = await sheetRows(res.body);
    expect(sheet.name).toBe("Users");
    expect(sheet.header.slice(0, 9)).toEqual(["Name", "Phone", "Email", "Backup email", "Type", "Education / Profession", "Payment", "Amount (INR)", "Transaction ID"]);
    expect(sheet.data).toHaveLength(26);
    const amountCol = sheet.header.indexOf("Amount (INR)");
    expect(typeof sheet.data[1]![amountCol]).toBe("number");
    expect(sheet.data.some((r) => r[sheet.header.indexOf("Created")] instanceof Date)).toBe(true);

    const unpaid = await sheetRows((await download(agent, "/api/admin/export/users?payment=unpaid")).body);
    expect(unpaid.data).toHaveLength(1);
    expect(unpaid.data[0]!.slice(0, 1)).toEqual(["Unpaid Person"]);
  });

  it("writes cell text literally (formula-looking input is not executed)", async () => {
    const agent = await adminAgent(app);
    await createCustomer({ name: "=HYPERLINK(\"http://evil\",\"x\")", email: "f@example.com" });
    const { data, header } = await sheetRows((await download(agent, "/api/admin/export/users")).body);
    expect(data[0]![header.indexOf("Name")]).toBe("=HYPERLINK(\"http://evil\",\"x\")");
  });

  it("exports payments and audit logs with their filters", async () => {
    const agent = await adminAgent(app);
    const id = (await agent.post("/api/admin/users").set(XHR).send(await withSignupOtp(agent, { name: "Asha Rao", phone: "+91 98765 43210", email: "asha@example.com", userType: "STUDENT", educationLevel: "UG", paymentDone: true, paymentValue: 999, transactionId: "UPI-777" }))).body.data.user.id;
    await agent.patch(`/api/admin/users/${id}/status`).set(XHR).send({ licenseStatus: "SUSPENDED" });

    const pay = await sheetRows((await download(agent, "/api/admin/export/payments?source=MANUAL")).body);
    expect(pay.name).toBe("Payments");
    const row = pay.data[0]!;
    expect(row[pay.header.indexOf("Transaction ID")]).toBe("UPI-777");
    expect(row[pay.header.indexOf("Amount")]).toBe(999);
    expect(row[pay.header.indexOf("Customer")]).toBe("Asha Rao");

    const logs = await sheetRows((await download(agent, "/api/admin/export/audit-logs?category=licenses")).body);
    expect(logs.data).toHaveLength(1);
    expect(logs.data[0]![logs.header.indexOf("Event")]).toBe("License suspended");
    expect(logs.data[0]![logs.header.indexOf("Customer email")]).toBe("asha@example.com");
  });

  it("records every export in the audit log", async () => {
    const agent = await adminAgent(app);
    await createCustomer();
    await download(agent, "/api/admin/export/users?license=ACTIVE&search=cust");
    const log = await prisma.auditLog.findFirstOrThrow({ where: { action: "DATA_EXPORTED" } });
    expect(log).toMatchObject({ actorType: "ADMIN", metadata: { export: "users", rows: 1, filters: { license: "ACTIVE", search: "cust" } } });
  });

  it("requires an admin session and validates the export type and filters", async () => {
    expect((await request(app).get("/api/admin/export/users")).status).toBe(401);
    const agent = await adminAgent(app);
    expect((await agent.get("/api/admin/export/passwords")).status).toBe(400);
    expect((await agent.get("/api/admin/export/users?license=BOGUS")).status).toBe(400);
  });
});
