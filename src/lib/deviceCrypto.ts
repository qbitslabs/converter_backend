import crypto from "node:crypto";
import { AppError, ErrorCode } from "./errors.js";

export type KeyAlgorithm = "ed25519" | "ecdsa-p256";

export interface ParsedPublicKey {
  pem: string;
  algorithm: KeyAlgorithm;
  key: crypto.KeyObject;
}

/**
 * Accepts an SPKI public key as PEM or base64/base64url DER.
 * Supported: Ed25519 (software keystores) and ECDSA P-256 (TPM / Secure Enclave friendly).
 * Anything that looks like a private key is rejected outright.
 */
export function parsePublicKey(input: string): ParsedPublicKey {
  const trimmed = input.trim();
  if (/PRIVATE KEY/i.test(trimmed)) {
    throw new AppError(400, ErrorCode.INVALID_PUBLIC_KEY, "Private keys must never be sent to the server");
  }

  let key: crypto.KeyObject;
  try {
    key = trimmed.startsWith("-----BEGIN")
      ? crypto.createPublicKey({ key: trimmed, format: "pem" })
      : crypto.createPublicKey({ key: Buffer.from(trimmed, "base64"), format: "der", type: "spki" });
  } catch {
    throw new AppError(400, ErrorCode.INVALID_PUBLIC_KEY, "Public key must be an SPKI key in PEM or base64 DER form");
  }
  if (key.type !== "public") {
    throw new AppError(400, ErrorCode.INVALID_PUBLIC_KEY, "Public key required");
  }

  let algorithm: KeyAlgorithm;
  if (key.asymmetricKeyType === "ed25519") {
    algorithm = "ed25519";
  } else if (key.asymmetricKeyType === "ec" && key.asymmetricKeyDetails?.namedCurve === "prime256v1") {
    algorithm = "ecdsa-p256";
  } else {
    throw new AppError(400, ErrorCode.INVALID_PUBLIC_KEY, "Unsupported key type (use Ed25519 or ECDSA P-256)");
  }

  const pem = key.export({ format: "pem", type: "spki" }).toString().trim();
  return { pem, algorithm, key };
}

/** Canonical byte string the device signs. Binding the action prevents cross-endpoint replay. */
export function challengeMessage(action: string, challengeId: string, nonce: string, rawDeviceId: string): Buffer {
  return Buffer.from(["qbits-convert-v1", action, challengeId, nonce, rawDeviceId].join("\n"), "utf8");
}

export function verifySignature(publicKeyPem: string, message: Buffer, signatureB64: string): boolean {
  let signature: Buffer;
  try {
    signature = Buffer.from(signatureB64, "base64");
  } catch {
    return false;
  }
  if (signature.length === 0 || signature.length > 512) return false;

  const key = crypto.createPublicKey(publicKeyPem);
  try {
    if (key.asymmetricKeyType === "ed25519") {
      return crypto.verify(null, message, key, signature);
    }
    // ECDSA: accept DER (OpenSSL/Node default) or raw r||s (WebCrypto / Secure Enclave).
    return (
      crypto.verify("sha256", message, { key, dsaEncoding: "der" }, signature) ||
      crypto.verify("sha256", message, { key, dsaEncoding: "ieee-p1363" }, signature)
    );
  } catch {
    return false;
  }
}
