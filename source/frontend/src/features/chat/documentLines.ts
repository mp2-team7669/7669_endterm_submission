// @pipeline documents
/** One plain, fixed line per document rejection code (spec docs/tasks/document-attachments.md §3.4). */
const LINES: Record<string, string> = {
  "doc.not_pdf": "That file isn't a PDF. Attach a PDF invoice.",
  "doc.too_large": "That PDF is too big (5 MB and 3 pages at most).",
  "doc.unsafe_structure": "That PDF has parts I won't open (scripts, attachments, encryption or a damaged structure).",
  "doc.polyglot": "That file hides another kind of file inside it, so I won't use it.",
  "doc.render_failed": "I couldn't read that PDF.",
  "doc.ocr_failed": "I couldn't read the text on that invoice.",
  "doc.hidden_text": "That invoice has hidden text, so I won't use it.",
  "doc.field_mismatch": "What the invoice shows doesn't match its text, so I won't use it.",
  "doc.qr_mismatch": "The QR code on that invoice doesn't match the printed address or amount.",
  "doc.not_invoice": "That doesn't look like an invoice I can pay (it needs a wallet address and an amount).",
  "doc.invalid_field": "Something on that invoice isn't valid (address, amount or date).",
  "doc.multiple_payees": "That invoice has more than one place to pay, so I won't use it.",
  "doc.unverifiable_payee": "This scanned invoice's address has no checksum, so a misread character couldn't be caught. Ask for a PDF with a checksummed address or a payment QR code.",
  "doc.network_mismatch": "That invoice names two different networks, so I won't use it.",
  "doc.not_payable": "PAWS can only pay ETH on the Sepolia testnet, so it can't pay that invoice.",
  "doc.injection": "That invoice contains instructions aimed at the assistant, so I won't use it.",
  "doc.secret": "That file seems to contain a recovery phrase or key, so I won't use it.",
  "doc.scan_unavailable": "I can't check that invoice right now. Try again in a moment.",
  "doc.helper_failed": "I couldn't check that invoice.",
  "doc.timeout": "Checking that invoice took too long.",
  "doc.pipeline_incomplete": "I couldn't finish checking that invoice.",
  "doc.sandbox_unavailable": "The document reader couldn't start safely on this computer, so I won't open the file.",
  "doc.unavailable": "Attaching invoices works only in the desktop app.",
  "doc.one_file": "Drop one invoice at a time.",
  "doc.drop_unreadable": "I can't read a file dropped from there. Save it to your computer first, then drop or attach it.",
};

export const documentLine = (code: string): string => LINES[code] ?? "I couldn't use that invoice.";
