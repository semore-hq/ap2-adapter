import { describe, it, expect, beforeAll } from "vitest";
import {
  createIntentMandate,
  createCartMandate,
  createPaymentMandate,
  verifyMandateChain,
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

describe("verifyMandateChain", () => {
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

  async function buildChain() {
    const intent = await createIntentMandate({
      issuerDid: userKp.did,
      subjectDid: userKp.did,
      claims: { naturalLanguage: "buy sunscreen under $30" },
      sign: signerFor(userKp),
    });
    const cart = await createCartMandate({
      issuerDid: agentKp.did,
      subjectDid: userKp.did,
      parentVcId: intent.id,
      claims: { items: [{ skuId: "sku_abc", qty: 1, priceUsd: "24.00" }] },
      sign: signerFor(agentKp),
    });
    const payment = await createPaymentMandate({
      issuerDid: merchantKp.did,
      subjectDid: userKp.did,
      parentVcId: cart.id,
      claims: { paymentProof: { rail: "card", authCode: "auth_123" } },
      sign: signerFor(merchantKp),
    });
    return { intent, cart, payment };
  }

  it("accepts a valid chain", async () => {
    const { intent, cart, payment } = await buildChain();
    const res = await verifyMandateChain([intent, cart, payment], { resolveDid: resolver() });
    expect(res.ok).toBe(true);
  });

  it("rejects a broken parent link", async () => {
    const { intent, cart, payment } = await buildChain();
    // tamper: payment parent does not match cart.id
    const mutated = { ...payment, parentVcId: "urn:uuid:bogus" };
    const res = await verifyMandateChain([intent, cart, mutated], { resolveDid: resolver() });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toBe("broken_parent_link");
  });

  it("rejects a missing mandate", async () => {
    const { intent, cart } = await buildChain();
    const res = await verifyMandateChain([intent, cart], { resolveDid: resolver() });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toBe("missing_mandate");
  });

  it("rejects a bad signature", async () => {
    const { intent, cart, payment } = await buildChain();
    const [h, p] = payment.jwt.split(".");
    const tampered = { ...payment, jwt: `${h}.${p}.AAAA` };
    const res = await verifyMandateChain([intent, cart, tampered], { resolveDid: resolver() });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toBe("bad_signature");
  });

  it("VC payload contains validFrom and issuer fields (W3C VC 2.0 §4.5/§4.6)", async () => {
    const { intent, cart, payment } = await buildChain();
    for (const m of [intent, cart, payment]) {
      // Mandate-level fields (typed surface)
      expect(m.validFrom).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      expect(m.issuer.id).toBe(m.issuerDid);
      expect(m.issuer.verificationMethod).toBe(m.proof.verificationMethod);

      // Decode the JWT body and confirm the VC envelope itself carries both.
      const parts = m.jwt.split(".");
      expect(parts).toHaveLength(3);
      const payloadB64 = parts[1] as string;
      const pad = payloadB64.length % 4 === 0 ? "" : "=".repeat(4 - (payloadB64.length % 4));
      const b64 = (payloadB64 + pad).replace(/-/g, "+").replace(/_/g, "/");
      const json = Buffer.from(b64, "base64").toString("utf-8");
      const body = JSON.parse(json) as { vc: { validFrom?: string; issuer?: { id?: string } } };
      expect(body.vc.validFrom).toBe(m.validFrom);
      expect(body.vc.issuer?.id).toBe(m.issuerDid);
    }
  });
});
