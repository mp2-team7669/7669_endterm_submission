// A synthetic invoice extraction for EXT-07 and EXT-08: a copy of PAWS backend/tests/documents/extractionFixture.ts at
// 3f2941f, kept here so the invoice tests also run on a PAWS source tree that ships without its tests/ folder.

export const PAYEE = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed";
export const KEY = "a".repeat(64);

export const f = <T>(value: T) => ({ value, page: 1, box: [10, 10, 100, 20] as [number, number, number, number], source: "text+ocr" as const });

export function extraction(over: Record<string, unknown> = {}, sha = "b".repeat(64)) {
  return {
    ok: true,
    version: 1,
    sha256: sha,
    kind: "invoice",
    scan: false,
    stages: ["D1", "D2", "D3", "D4", "D5", "D6", "D8", "D9"],
    fields: {
      payeeAddress: f(PAYEE),
      amount: f("0.25"),
      token: f("ETH"),
      fiat: null,
      chain: f("sepolia"),
      dueDate: f("2026-12-31"),
      invoiceNo: f("INV-2026-001"),
      payeeName: f("Acme Design Studio"),
      ...over,
    },
    arithmetic: "consistent",
    qr: { present: false, agrees: null },
    lineItems: [
      { description: "Logo design", amount: "0.20" },
      { description: "Brand kit", amount: "0.05" },
    ],
    crops: { address: "data:image/png;base64,iVBORw0KGgo=", amount: null },
  };
}
