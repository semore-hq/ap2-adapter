// @semore/ap2-adapter — public entrypoint.
// Skeleton scaffolds for AP2 Intent → Cart → Payment mandate chain.
// Real Ed25519 signing + did:web resolution are delegated to the caller.

export type {
  AnyMandate,
  CartMandate,
  CartMandateItem,
  CreateMandateInput,
  IntentMandate,
  MandateProof,
  MandateType,
  // v0.2.0 — multi-merchant split typings (ADR-0074 §5).
  MerchantRole,
  MerchantSplit,
  PaymentMandate,
  PaymentProof,
  VerifyChainOptions,
  VerifyChainReason,
  VerifyChainResult,
} from "./types.js";

import type {
  AnyMandate,
  CartMandate,
  CreateMandateInput,
  IntentMandate,
  MandateType,
  PaymentMandate,
  VerifyChainOptions,
  VerifyChainReason,
  VerifyChainResult,
} from "./types.js";

const AP2_CONTEXT = [
  "https://www.w3.org/ns/credentials/v2",
  "https://ap2-protocol.org/context/v1",
] as const;

function b64url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  const b64 = typeof btoa === "function" ? btoa(bin) : Buffer.from(bin, "binary").toString("base64");
  return b64.replace(/=+$/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function b64urlDecode(s: string): Uint8Array {
  const pad = s.length % 4 === 0 ? "" : "=".repeat(4 - (s.length % 4));
  const b64 = (s + pad).replace(/-/g, "+").replace(/_/g, "/");
  const bin = typeof atob === "function" ? atob(b64) : Buffer.from(b64, "base64").toString("binary");
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const ab = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(ab).set(bytes);
  return ab;
}

function capitalize(s: MandateType): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

async function buildMandate<T extends MandateType>(
  type: T,
  input: CreateMandateInput<T>,
): Promise<Extract<AnyMandate, { type: T }>> {
  const now = (input.now ?? (() => Math.floor(Date.now() / 1000)))();
  const id = `urn:uuid:${(globalThis.crypto?.randomUUID?.() ?? `test-${now}-${Math.random().toString(36).slice(2)}`)}`;
  const verificationMethod = `${input.issuerDid}${input.keyId ?? "#key-1"}`;
  // W3C VC Data Model 2.0 §4.5 / §4.6 — VC body carries its own issuer + validFrom
  // independent of the JWT envelope claims. We populate both so an offline VC-layer
  // verifier can validate without re-parsing the JWT.
  const validFrom = new Date(now * 1000).toISOString();
  const vcIssuer = { id: input.issuerDid, verificationMethod };

  const header = { alg: "EdDSA", typ: "JWT", kid: verificationMethod };
  const body = {
    iss: input.issuerDid,
    sub: input.subjectDid,
    jti: id,
    iat: now,
    nbf: now,
    vc: {
      "@context": AP2_CONTEXT,
      id,
      type: ["VerifiableCredential", `AP2${capitalize(type)}Mandate`],
      issuer: vcIssuer,
      validFrom,
      credentialSubject: { id: input.subjectDid, ...(input.claims as Record<string, unknown>) },
      ...(input.parentVcId ? { parent: input.parentVcId } : {}),
    },
  };

  const headerB64 = b64url(new TextEncoder().encode(JSON.stringify(header)));
  const bodyB64 = b64url(new TextEncoder().encode(JSON.stringify(body)));
  const signingInput = toArrayBuffer(new TextEncoder().encode(`${headerB64}.${bodyB64}`));
  const sig = input.sign
    ? await input.sign(new Uint8Array(signingInput))
    : new TextEncoder().encode(`unsigned-test-${type}`);
  const jwt = `${headerB64}.${bodyB64}.${b64url(sig)}`;

  const mandate = {
    type,
    id,
    issuerDid: input.issuerDid,
    subjectDid: input.subjectDid,
    ...(input.parentVcId !== undefined ? { parentVcId: input.parentVcId } : {}),
    issuedAt: now,
    validFrom,
    issuer: vcIssuer,
    claims: input.claims,
    jwt,
    proof: {
      type: "Ed25519Signature2020" as const,
      created: validFrom,
      verificationMethod,
      proofPurpose: "assertionMethod" as const,
      proofValue: b64url(sig),
    },
  } as unknown as Extract<AnyMandate, { type: T }>;

  return mandate;
}

export function createIntentMandate(
  input: CreateMandateInput<"intent">,
): Promise<IntentMandate> {
  return buildMandate("intent", input);
}

export function createCartMandate(input: CreateMandateInput<"cart">): Promise<CartMandate> {
  return buildMandate("cart", input);
}

export function createPaymentMandate(
  input: CreateMandateInput<"payment">,
): Promise<PaymentMandate> {
  return buildMandate("payment", input);
}

function chainFail(reason: VerifyChainReason, at?: number): VerifyChainResult {
  return at === undefined ? { ok: false, reason } : { ok: false, reason, at };
}

/**
 * Verify structural + cryptographic integrity of an AP2 mandate chain.
 *
 * Checks performed:
 *  1. Chain is exactly `[intent, cart, payment]`, in order.
 *  2. `cart.parentVcId === intent.id` and `payment.parentVcId === cart.id`.
 *  3. Each JWT signature validates against the issuer's DID document keys.
 */
export async function verifyMandateChain(
  chain: readonly AnyMandate[],
  opts: VerifyChainOptions,
): Promise<VerifyChainResult> {
  if (!chain || chain.length === 0) return chainFail("empty_chain");
  if (chain.length !== 3) return chainFail("missing_mandate");

  const [intent, cart, payment] = chain;
  if (!intent || !cart || !payment) return chainFail("missing_mandate");
  if (intent.type !== "intent") return chainFail("wrong_order", 0);
  if (cart.type !== "cart") return chainFail("wrong_order", 1);
  if (payment.type !== "payment") return chainFail("wrong_order", 2);

  if (cart.parentVcId !== intent.id) return chainFail("broken_parent_link", 1);
  if (payment.parentVcId !== cart.id) return chainFail("broken_parent_link", 2);

  for (let i = 0; i < chain.length; i++) {
    const m = chain[i]!;
    const parts = m.jwt.split(".");
    if (parts.length !== 3) return chainFail("malformed_jwt", i);
    const [h, p, s] = parts as [string, string, string];

    const keys = await opts.resolveDid(m.issuerDid);
    const key = keys[m.proof.verificationMethod];
    if (!key) return chainFail("unknown_verification_method", i);

    const signingInput = toArrayBuffer(new TextEncoder().encode(`${h}.${p}`));
    const sig = toArrayBuffer(b64urlDecode(s));
    let valid = false;
    try {
      valid = await crypto.subtle.verify({ name: "Ed25519" }, key, sig, signingInput);
    } catch {
      return chainFail("bad_signature", i);
    }
    if (!valid) return chainFail("bad_signature", i);
  }

  return { ok: true };
}
