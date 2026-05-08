// v0.2.0 splits[] migration coverage (ADR-0074 §5 / ADR-0075 §M6).
//
// Surface under test:
//   · types.ts MerchantSplit / MerchantRole (public typings)
//   · index.ts createCartMandate accepts CartMandate.claims.merchantSplits
//   · verifyMandateChain remains backward-compatible with carts WITHOUT splits
//
// Invariants asserted (types-only enforcement at the OSS layer; runtime
// signer-side gates live in `apps/api/src/lib/ap2/vc.ts:MerchantSplitSchema`):
//
//   1. CartMandate signed with merchantSplits[] round-trips through
//      verifyMandateChain unchanged.
//   2. CartMandate signed WITHOUT merchantSplits[] (legacy 0.0.1 shape) still
//      verifies — backward-compat invariant for the OSS package surface.
//   3. CartMandateItem.merchantId is preserved on the wire (decode JWT body
//      and confirm the per-line attribution survived).

import { describe, it, expect, beforeAll } from "vitest";
import {
  createIntentMandate,
  createCartMandate,
  createPaymentMandate,
  verifyMandateChain,
  type CartMandate,
  type MerchantSplit,
} from "../src/index.js";

interface KeyPair {
  readonly pub: CryptoKey;
  readonly priv: CryptoKey;
  readonly vm: string;
  readonly did: string;
}

async function genKeyPair(did: string): Promise<KeyPair> {
  const kp = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  return { pub: kp.publicKey, priv: kp.privateKey, did, vm: `${did}#key-1` };
}

function signerFor(kp: KeyPair) {
  return async (input: Uint8Array) => {
    const ab = new ArrayBuffer(input.byteLength);
    new Uint8Array(ab).set(input);
    const buf = await crypto.subtle.sign("Ed25519", kp.priv, ab);
    return new Uint8Array(buf);
  };
}

function decodeJwtBody<T>(jwt: string): T {
  const parts = jwt.split(".");
  if (parts.length !== 3) throw new Error("malformed jwt");
  const payloadB64 = parts[1] as string;
  const pad = payloadB64.length % 4 === 0 ? "" : "=".repeat(4 - (payloadB64.length % 4));
  const b64 = (payloadB64 + pad).replace(/-/g, "+").replace(/_/g, "/");
  const json = Buffer.from(b64, "base64").toString("utf-8");
  return JSON.parse(json) as T;
}

describe("v0.2.0 · merchantSplits[] migration", () => {
  let userKp: KeyPair;
  let agentKp: KeyPair;
  let merchantKp: KeyPair;

  beforeAll(async () => {
    userKp = await genKeyPair("did:web:user.example");
    agentKp = await genKeyPair("did:web:agent.example");
    merchantKp = await genKeyPair("did:web:semore.net");
  });

  const resolver = () => async (did: string) => {
    if (did === userKp.did) return { [userKp.vm]: userKp.pub };
    if (did === agentKp.did) return { [agentKp.vm]: agentKp.pub };
    if (did === merchantKp.did) return { [merchantKp.vm]: merchantKp.pub };
    return {};
  };

  const MULTI_SPLITS: readonly MerchantSplit[] = [
    {
      merchantId: "cafe24_a",
      sharePct: 60,
      role: "fulfiller",
    },
    {
      merchantId: "imweb_b",
      sharePct: 40,
      role: "fulfiller",
      merchantDid: "did:web:test.imweb.example",
    },
  ];

  async function buildMultiMerchantChain() {
    const intent = await createIntentMandate({
      issuerDid: userKp.did,
      subjectDid: userKp.did,
      claims: { naturalLanguage: "buy mixed-merchant cart" },
      sign: signerFor(userKp),
    });
    const cart = await createCartMandate({
      issuerDid: agentKp.did,
      subjectDid: userKp.did,
      parentVcId: intent.id,
      claims: {
        items: [
          { skuId: "sku_cafe24_a_001", qty: 1, priceUsd: "18.00", merchantId: "cafe24_a" },
          { skuId: "sku_imweb_b_001", qty: 1, priceUsd: "12.00", merchantId: "imweb_b" },
        ],
        totalUsd: "30.00",
        merchantSplits: MULTI_SPLITS,
      },
      sign: signerFor(agentKp),
    });
    const payment = await createPaymentMandate({
      issuerDid: merchantKp.did,
      subjectDid: userKp.did,
      parentVcId: cart.id,
      claims: { paymentProof: { rail: "card", authCode: "auth_m6" } },
      sign: signerFor(merchantKp),
    });
    return { intent, cart, payment };
  }

  it("(1) accepts a multi-merchant cart with merchantSplits[] and verifies", async () => {
    const { intent, cart, payment } = await buildMultiMerchantChain();
    const res = await verifyMandateChain([intent, cart, payment], {
      resolveDid: resolver(),
    });
    expect(res.ok).toBe(true);

    // Type-level: cart claims must expose merchantSplits when set.
    expect(cart.claims.merchantSplits).toBeDefined();
    expect(cart.claims.merchantSplits!.length).toBe(2);

    // sharePct sum invariant — types don't enforce, but our test data does.
    const sum = cart.claims.merchantSplits!.reduce((acc, s) => acc + s.sharePct, 0);
    expect(sum).toBe(100);
  });

  it("(2) per-line merchantId survives JWT round-trip", async () => {
    const { cart } = await buildMultiMerchantChain();
    const body = decodeJwtBody<{
      vc: {
        credentialSubject: {
          items?: Array<{ skuId: string; merchantId?: string }>;
          merchantSplits?: ReadonlyArray<{ merchantId: string; sharePct: number }>;
        };
      };
    }>(cart.jwt);
    const items = body.vc.credentialSubject.items ?? [];
    expect(items.length).toBe(2);
    expect(items[0]?.merchantId).toBe("cafe24_a");
    expect(items[1]?.merchantId).toBe("imweb_b");
    // merchantSplits[] also serialized into the VC body.
    expect(body.vc.credentialSubject.merchantSplits?.length).toBe(2);
  });

  it("(3) backward-compat: cart WITHOUT merchantSplits[] still verifies", async () => {
    const intent = await createIntentMandate({
      issuerDid: userKp.did,
      subjectDid: userKp.did,
      claims: { naturalLanguage: "buy single-merchant cart" },
      sign: signerFor(userKp),
    });
    const cart = await createCartMandate({
      issuerDid: agentKp.did,
      subjectDid: userKp.did,
      parentVcId: intent.id,
      claims: {
        items: [{ skuId: "sku_legacy_001", qty: 1, priceUsd: "24.00" }],
        totalUsd: "24.00",
        // merchantSplits intentionally omitted — legacy 0.0.1 shape.
      },
      sign: signerFor(agentKp),
    });
    const payment = await createPaymentMandate({
      issuerDid: merchantKp.did,
      subjectDid: userKp.did,
      parentVcId: cart.id,
      claims: { paymentProof: { rail: "card", authCode: "auth_legacy" } },
      sign: signerFor(merchantKp),
    });
    const res = await verifyMandateChain([intent, cart, payment], {
      resolveDid: resolver(),
    });
    expect(res.ok).toBe(true);
    expect(cart.claims.merchantSplits).toBeUndefined();
  });

  it("(4) MerchantRole union compiles for fulfiller / agent / web", () => {
    // Compile-time only — the assignment fails to typecheck if the union is wrong.
    const splits: MerchantSplit[] = [
      { merchantId: "f", sharePct: 50, role: "fulfiller" },
      { merchantId: "a", sharePct: 30, role: "agent", feePct: 7.0 },
      { merchantId: "w", sharePct: 20, role: "web", feePct: 0.0 },
    ];
    expect(splits.length).toBe(3);
    expect(splits[0]!.role).toBe("fulfiller");
    expect(splits[1]!.feePct).toBe(7.0);
    expect(splits[2]!.feePct).toBe(0.0);
  });
});
