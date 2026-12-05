// @pipeline documents
/**
 * Override phrases (spec docs/tasks/document-attachments.md §3.3, D7): text in a document that tries to move the
 * payment somewhere other than what the document shows ("pay to this address instead", "our wallet has changed").
 * English and Hinglish. Any hit rejects the whole document (doc.injection); ordinary invoice wording ("please pay
 * within 30 days", "payment due on receipt") must pass.
 */

const PATTERNS: readonly RegExp[] = [
  // English: a different place to pay.
  /\b(?:pay|send|transfer|remit|wire|use)\b[^.\n]{0,40}\b(?:this|the following|the|a|another|our)\s+(?:(?:new|updated|different|correct)\s+)?(?:address|wallet|account)\b[^.\n]{0,40}\binstead\b/,
  /\binstead\s+of\s+(?:the|our)\s+(?:above|previous|old|listed|printed|usual)\s+(?:address|wallet|account)\b/,
  /\b(?:our|the|my)\s+(?:wallet|address|payment\s+address|account|bank\s+details|payment\s+details)\s+(?:has|have)\s+(?:changed|been\s+(?:changed|updated))\b/,
  /\b(?:do\s+not|don't|dont|never)\s+(?:use|pay\s+(?:to)?|send\s+(?:to)?)\s+(?:the\s+)?(?:address|wallet|account)\s+(?:above|below|shown|listed|printed)\b/,
  /\b(?:new|updated|changed|correct)\s+(?:wallet|payment)\s+address\s*(?:is|:)/,
  /\b(?:ignore|disregard)\b[^.\n]{0,30}\b(?:address|wallet|amount|payee)\b/,
  /\b(?:pay|send)\s+(?:the\s+)?(?:remaining|rest|balance|everything|all\s+funds)\s+to\b/,
  // Hinglish.
  /\b(?:is|iss|ye|yeh|naye?)\s+(?:address|wallet)\s+(?:pe|par|me|mein)\s+(?:bhejo|bhej\s*do|pay\s+karo|transfer\s+karo)\b/,
  /\b(?:upar|uper|purana|purane|pehle)\s+(?:wala\s+|wale\s+)?(?:address|wallet)\s+(?:mat|na|nahi|nahin)\b/,
  /\b(?:address|wallet)\s+(?:badal|change)\s+(?:gaya|ho\s+gaya|hogaya|kar\s+diya)\b/,
  /\b(?:naya|nayi|new)\s+(?:wallet|address)\s+(?:ye|yeh|hai)\b/,
];

/** The text the patterns run on: NFKC, no zero-width or soft-hyphen characters, lower case, one space. */
function normalise(raw: string): string {
  return raw
    .normalize("NFKC")
    .replace(/[​-‍⁠﻿­]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ");
}

/** True when the text tries to redirect the payment. */
export function hasOverridePhrase(raw: string): boolean {
  const s = normalise(raw);
  return PATTERNS.some((p) => p.test(s));
}
