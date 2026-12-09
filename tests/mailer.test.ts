import { afterEach, describe, expect, it, vi } from "vitest";
import { getMailer, HttpMailer, MemoryMailer, setMailer } from "../src/lib/mailer.js";

const content = {
  subject: "123456 is your code",
  text: "Your code: 123456",
  html: "<p>123456</p>",
};

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("HttpMailer", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("posts the message to /api/send with a bearer token", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const fetchImpl = vi.fn(async () => jsonResponse(200, { success: true, message: "Email sent successfully" }));
    const mailer = new HttpMailer({
      baseUrl: "https://qbits-mailer.vercel.app",
      apiKey: "test-mailer-key-0123456789",
      fetchImpl,
    });

    await mailer.send("user@example.com", content);

    expect(fetchImpl).toHaveBeenCalledOnce();
    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://qbits-mailer.vercel.app/api/send");
    expect(init.method).toBe("POST");
    expect(init.headers).toMatchObject({
      Authorization: "Bearer test-mailer-key-0123456789",
      "Content-Type": "application/json",
    });
    expect(JSON.parse(String(init.body))).toEqual({
      to: "user@example.com",
      subject: content.subject,
      html: content.html,
      text: content.text,
    });
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(info.mock.calls.flat().join(" ")).not.toContain("123456");
  });

  it("throws when the mailer responds with success:false", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const fetchImpl = vi.fn(async () => jsonResponse(200, { success: false, message: "Email delivery failed" }));
    const mailer = new HttpMailer({ baseUrl: "https://qbits-mailer.vercel.app", apiKey: "k", fetchImpl });

    await expect(mailer.send("user@example.com", content)).rejects.toThrow("Email delivery failed (200)");
    expect(error.mock.calls.flat().join(" ")).not.toContain("123456");
    expect(error.mock.calls.flat().join(" ")).toContain("status 200");
  });

  it("throws on a non-2xx response without logging the message body", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const fetchImpl = vi.fn(async () => jsonResponse(502, { success: false, message: "Email delivery failed" }));
    const mailer = new HttpMailer({ baseUrl: "https://qbits-mailer.vercel.app", apiKey: "k", fetchImpl });

    await expect(mailer.send("user@example.com", content)).rejects.toThrow("Email delivery failed (502)");
    expect(error.mock.calls.flat().join(" ")).not.toContain("Your code");
  });

  it("maps a timeout to a delivery failure", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const fetchImpl = vi.fn(async () => {
      const err = new Error("The operation was aborted due to timeout");
      err.name = "TimeoutError";
      throw err;
    });
    const mailer = new HttpMailer({ baseUrl: "https://qbits-mailer.vercel.app", apiKey: "k", fetchImpl });

    await expect(mailer.send("user@example.com", content)).rejects.toThrow("Email delivery failed (timeout)");
  });

  it("maps a network failure to a delivery failure", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const fetchImpl = vi.fn(async () => {
      throw new Error("connect ECONNREFUSED");
    });
    const mailer = new HttpMailer({ baseUrl: "https://qbits-mailer.vercel.app", apiKey: "k", fetchImpl });

    await expect(mailer.send("user@example.com", content)).rejects.toThrow("Email delivery failed (unreachable)");
  });
});

describe("MemoryMailer", () => {
  const previous = getMailer();

  afterEach(() => {
    setMailer(previous);
  });

  it("still captures mail through setMailer", async () => {
    const memory = new MemoryMailer();
    setMailer(memory);

    await getMailer().send("user@example.com", content);

    expect(getMailer()).toBe(memory);
    expect(memory.outbox).toEqual([{ to: "user@example.com", ...content }]);
    memory.clear();
    expect(memory.outbox).toHaveLength(0);
  });
});
