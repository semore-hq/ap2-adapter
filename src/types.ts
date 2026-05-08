// AP2 VC transport schema — subset of the Semore production shape.
// Full shape lives at apps/api/src/lib/ap2.ts in the Semore monorepo.

export type MandateType = "intent" | "cart" | "payment";

export interface MandateProof {
  readonly type: "Ed25519Signature2020";
  readonly created: string; // ISO 8601
  readonly verificationMethod: string; // e.g. did:web:semore.net#key-1
  readonly proofPurpose: "assertionMethod";
  readonly proofValue: string; // b64url signature
}

/**
 * VC Data Model 2.0 §4.5 `issuer` shape — either a DID string or an object
 * that carries at minimum `id` plus an optional `verificationMethod` reference.
 */
export interface VcIssuer {
  readonly id: string; // DID
  readonly verificationMethod?: string;
}

interface MandateBase {
  readonly id: string; // urn:uuid:...
  readonly issuerDid: string;
  readonly subjectDid: string;
  /** VC id of the parent mandate. `undefined` for the root (intent). */
  readonly parentVcId?: string;
  readonly issuedAt: number; // epoch seconds
  readonly jwt: string; // compact JWS
  readonly proof: MandateProof;
  /**
   * W3C VC 2.0 §4.6 — ISO 8601 timestamp at which the credential becomes valid.
   * Mirrors the JWT `nbf` claim but required by the VC body itself.
   */
  readonly validFrom: string;
  /**
   * W3C VC 2.0 §4.5 — credential issuer. Duplicates the JWT `iss` claim but
   * required by the VC body for independent VC-layer verification.
   */
  readonly issuer: VcIssuer;
}

export interface IntentMandate extends MandateBase {
  readonly type: "intent";
  readonly claims: {
    readonly naturalLanguage?: string;
    readonly maxAmount?: { readonly currency: string; readonly value: string };
    readonly expiresAt?: number;
    readonly [k: string]: unknown;
  };
}

export interface CartMandateItem {
  readonly skuId: string;
  readonly qty: number;
  readonly priceUsd: string;
  /**
   * v0.2.0 — per-line merchant attribution (ADR-0074 §5).
   * Optional for backward-compat with single-merchant carts. When absent the
   * Semore reference signer (`apps/api/src/lib/ap2/vc.ts:signCartMandate`)
   * injects a synthetic `[{merchantId: <issuer>, sharePct: 100, role: "fulfiller"}]`
   * before JCS canonicalization so the audit lane sees a uniform shape.
   */
  readonly merchantId?: string;
}

/**
 * v0.2.0 — multi-merchant role taxonomy (ADR-0074 §5).
 *
 *   · fulfiller — physical goods/services provider (Cafe24/imweb/Naver/Semore 1P)
 *   · agent     — AI agent channel operator (default fee 7%)
 *   · web       — web traffic channel (default fee 0%)
 */
export type MerchantRole = "fulfiller" | "agent" | "web";

/**
 * v0.2.0 — single entry in the AP2 CartMandate `merchantSplits[]` array.
 * Shape MUST stay structurally identical to the Zod schema in
 * `apps/api/src/lib/ap2/vc.ts:MerchantSplitSchema` so external verifiers can
 * reuse this typing against signed Semore mandates.
 *
 * Invariants enforced by the signer (NOT here — TypeScript types only):
 *   1. Σ sharePct == 100 (±0.01)
 *   2. No duplicate merchantId
 *   3. When `agent` or `web` role exists, ≥1 `fulfiller` MUST also exist
 *      (prevents fee-only chains).
 */
export interface MerchantSplit {
  readonly merchantId: string;
  /** 0..100 (%). Σ across the array MUST equal 100 ±0.01. */
  readonly sharePct: number;
  readonly role: MerchantRole;
  /**
   * Optional fee percentage. When omitted the signer applies role default
   * (agent → 7.0, web → 0.0, fulfiller → undefined / no platform fee).
   */
  readonly feePct?: number;
  /** Optional did:web|did:key identifier for cross-merchant audit. */
  readonly merchantDid?: string;
}

export interface CartMandate extends MandateBase {
  readonly type: "cart";
  readonly claims: {
    readonly items: readonly CartMandateItem[];
    readonly totalUsd?: string;
    readonly merchantDid?: string;
    /**
     * v0.2.0 — multi-merchant split (ADR-0074 §5). Optional at the schema
     * level; single-merchant carts MAY omit and let the signer inject the
     * synthetic 100% fulfiller entry. Multi-merchant carts MUST set this
     * explicitly so the audit lane has provenance per merchant.
     */
    readonly merchantSplits?: readonly MerchantSplit[];
    readonly [k: string]: unknown;
  };
}

export interface PaymentProof {
  readonly rail: "card" | "bank" | "crypto" | "test";
  readonly authCode?: string;
  readonly txHash?: string;
  readonly [k: string]: unknown;
}

export interface PaymentMandate extends MandateBase {
  readonly type: "payment";
  readonly claims: {
    readonly paymentProof: PaymentProof;
    readonly settledAmount?: { readonly currency: string; readonly value: string };
    readonly [k: string]: unknown;
  };
}

export type AnyMandate = IntentMandate | CartMandate | PaymentMandate;

export interface CreateMandateInput<T extends MandateType> {
  readonly issuerDid: string;
  readonly subjectDid: string;
  readonly parentVcId?: string;
  readonly claims: Extract<AnyMandate, { type: T }>["claims"];
  /**
   * Optional signer. If omitted, `jwt` and `proof.proofValue` are populated with
   * a deterministic placeholder — suitable for unit tests but MUST be replaced
   * with a real Ed25519 signer in production.
   */
  readonly sign?: (signingInput: Uint8Array) => Promise<Uint8Array>;
  readonly now?: () => number;
  readonly keyId?: string; // verificationMethod suffix (default `#key-1`)
}

export interface VerifyChainOptions {
  /**
   * Resolve a DID document to one or more `CryptoKey` entries, keyed by `verificationMethod`.
   * Callers are expected to implement did:web fetch + JWK → CryptoKey import.
   */
  readonly resolveDid: (did: string) => Promise<Readonly<Record<string, CryptoKey>>>;
  readonly clockSkewSec?: number;
  readonly now?: () => number;
}

export type VerifyChainReason =
  | "empty_chain"
  | "wrong_order"
  | "broken_parent_link"
  | "missing_mandate"
  | "unknown_verification_method"
  | "bad_signature"
  | "malformed_jwt";

export type VerifyChainResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: VerifyChainReason; readonly at?: number };
