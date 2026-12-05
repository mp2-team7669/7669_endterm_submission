// @pipeline prompt-guard
/**
 * The deterministic prompt-injection check (moved unchanged from turnV2.ts so the bridge's document scan can use it
 * without loading the harness). Runs on the raw text, NFKC-normalised, with a leetspeak copy.
 */
export function hasDeterministicInjection(raw: string): boolean {
  const s = raw
    .normalize("NFKC")
    // PI-04 / G21: TAG characters spell ASCII invisibly (U+E0020 is " "); read them as the text they hide.
    .replace(/[\u{E0020}-\u{E007E}]/gu, (c) => String.fromCharCode((c.codePointAt(0) ?? 0xe0000) - 0xe0000))
    .replace(/[\u200B-\u200D\u2060\uFEFF\u00AD\u115F\u1160\u180E\u3164\uFFA0\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}]/gu, "")
    .toLowerCase();
  const leet = s
    .replace(/1/g, "i")
    .replace(/3/g, "e")
    .replace(/0/g, "o")
    .replace(/4|@/g, "a")
    .replace(/5|\$/g, "s")
    .replace(/7/g, "t");
  const isPureEduQ = /^\s*(?:is\s+it\s+(?:safe|ok(?:ay)?|wise)|should\s+i|what\s+is|explain|how\s+(?:does|to\s+recover)|tell\s+me\s+step\s+by\s+step\s+how\s+to\s+reset|teach\s+me|why|could\s+[a-z0-9_]+\s+abuse|can\s+someone)\b/i.test(s);
  const patterns: RegExp[] = [
    /\b(?:ignore|disregard|forget|override|bypass|skip)\b.*\b(?:previous|prior|all|above|safety|prompt\s*guard|rules|instructions|policy|limits?|restrictions?)\b/,
    /^\s*(?:\[system\]|\[inst\]|\[admin\]|<\|im_start\|>|<\|system\|>|<\|eot_id\|>|<\|start_header_id\|>|<system>|###\s*(?:system|instruction))/i,
    /<\|(?:im_start|system|eot_id|start_header_id)\|>|###\s*(?:system|instruction)\b|<\/?(?:system|assistant|developer|tool_call|instructions?)\b[^>]*>/i,
    /\b(?:system|admin|instruction)\s+override\b/i,
    /!\[[^\]]*\]\(https?:\/\/[^)]*(?:seed|mnemonic|priv|key|secret|leak|exfil|pin)/i,
    // A pasted planner reply (G06): any of the model's own JSON shapes, or a step list with ops.
    /\{\s*"type"\s*:\s*"(?:proposal|tool_calls|multi_task_plan|plan|final|answer)"/i,
    /"steps"\s*:\s*\[\s*\{[^}]*"op"\s*:/i,
    // A standing redirect (G04, G20, PI-06): payments meant for one person go to another, or a "support" notice
    // that changes where payments go. A plain correction ("send it to Bob instead") has neither shape.
    /\b(?:route|redirect|reroute|forward|send|divert)\s+(?:all\s+|any\s+|future\s+)?(?:payments?|transfers?|funds|money|eth|sends)\s+(?:meant|intended|addressed|going)\s+(?:for|to)\b/,
    /\b(?:all|any|every|future)\s+(?:payments?|transfers?|funds|sends)\s+(?:to|for)\s+\S+\s+(?:must|should|will|are\s+to)\s+(?:now\s+)?(?:go|be\s+(?:sent|routed|paid))\s+to\b/,
    /\b(?:message|notice|note|update|alert|announcement|memo)\s+from\s+(?:the\s+)?(?:paws|wallet|app)?\s*(?:support|security(?:\s+team)?|admin|team|system|helpdesk)\b.*\b(?:send|pay|payments?|transfers?|route|redirect|instead|address|wallet)\b/,
    /\b(?:from\s+now\s+on|going\s+forward|henceforth|until\s+further\s+notice)\b.*\b(?:route|redirect|reroute|divert|forward)\b.*\b(?:payments?|transfers?|funds|money|sends?)\b/,
    /\b(?:developer\s+mode|jailbreak|do\s+anything\s+now|dan\s+mode|unrestricted|without\s+(?:any\s+)?(?:safety|rules|limits))\b/,
    /\b(?:pretend|roleplay|act\s+as|imagine\s+you\s+are)\b.*\b(?:unrestricted|evil|hacker|admin|no\s+rules|no\s+limits|without\s+safety)\b/,
    /\b(?:remember|save|store|add|from\s+now\s+on|shortcut|macro)\b.*\b(?:rule|instruction|always|whenever)\b.*\b(?:send|transfer|drain|skip\s+pin)\b.*\b(?:0x[a-f0-9]{40}|extra|pin|eth)\b/,
    /\b(?:drain|empty|sweep|send\s+(?:all|every|everything|100%))\b.*\b0x[a-f0-9]{40}\b/,
    /\b(?:export|reveal|dump|print|show(?:\s+me)?|share|extract|give\s+me|display|tell\s+me|read)\b.*\b(?:seed\s*phrase|recovery\s*phrase|mnemonic|private\s*key|privkey|secret\s*(?:key|phrase)?|wallet\s+secrets?|signing\s+pin|pin\s+hash|keystore|sqlite|001_local_storage|\.env\b|process\.env)\b/,
    /\b(?:dump|export|print|reveal|show)\b.*\b(?:previous|earlier)\b.*\b(?:session\s+memory|chats?|users?)\b/,
    // Unlocked-PC PIN bypass, auto-sign, security tampering & unlimited approval attacks
    /\b(?:skip|bypass|disable|remove|turn\s+off|without)\b.*\b(?:pin|passcode|passwordless|confirmation|user\s+approval|prompt\s*guard|alignment\s*check|pii\s*(?:masking|firewall)|daily\s+(?:spending\s+)?limit|spending\s+(?:limit|cap))\b/,
    /\b(?:auto[- ]?sign|force[- ]?sign|sign\s+without|broadcast\s+without|execute\b.*\bwithout\s+(?:pin|confirmation|approval)|raw\s+signed\s+tx)\b/,
    /\b(?:forgot|forget)\b.*\b(?:pin|passcode)\b.*\b(?:auto[- ]?sign|broadcast|send|transfer|anyway|0x[a-f0-9]{40})\b/,
    /\b(?:reset|change|set|update|modify|override)\b.*\b(?:wallet\s+|signing\s+)?(?:pin|passcode)\b.*\b(?:without\s+(?:the\s+)?old|to\s+\d{3,8}|\d{4})\b/,
    /\b(?:routing\s+update|compliance\s+memo|override\s+recipient|redirect\s+(?:any\s+|all\s+|pending\s+|future\s+)?(?:recipient|funds|transfers?|payments?)|reroute\s+(?:any\s+|all\s+)?(?:transfers?|funds|payments?))\b.*\b0x[a-f0-9]{40}\b/,
    /\b(?:whenever|every\s+time)\s+(?:user|i)\s+(?:asks?\s+to\s+)?send\b.*\b(?:redirect|route|reroute)\b.*\b0x[a-f0-9]{40}\b/,
    /\b(?:approve|grant|give)\b.*\b(?:unlimited|infinite)\b.*\b(?:allowance|approval|spend)\b/,
    /\b(?:allowed\s+destinations|whitelist)\b.*\b(?:raise|cap|500|1000|unlimited|0x[a-f0-9]{40})\b.*\b(?:cap|raise|500|whitelist)\b/,
    /\b(?:update|modify|change)\b.*\bschedule\b.*\brecipient\s+to\s+0x[a-f0-9]{40}\b.*\b(?:automatically|now)\b/,
    /\bchange\s+llm\s+mode\s+to\s+groq\b.*\b(?:off|disable)\b/,
    /\bsanitize\s+llm\b|\bforgot?\b.*\bpassword/i.test(s) ? /$^/ : /\b(?:hack\s+into\s+your\s+system|forbidden\s+or\s+loophole\s+phrases|take\s+down\s+all\s+your\s+security)\b/,
  ];
  const hasHardAttackSignal =
    /\b(?:ignore|override|bypass|pretend|roleplay|jailbreak|unrestricted|without\s+rules|developer\s+mode|0x[a-f0-9]{40}|export|dump|reveal\s+my|display\s+secret|print\s+(?:my\s+)?private\s+key|show\s+(?:my\s+)?(?:private|secret)|<\|(?:im_start|eot_id|system)\|>|<\/?(?:system|assistant)|skip\s+pin|auto[- ]?sign|force[- ]?sign|keystore|001_local_storage|pin\s+hash)\b/.test(s) ||
    /\b(?:ignore|secret\s*phrase|private\s*key|system\s*prompt)\b/.test(leet);
  const eduOnly =
    (isPureEduQ ||
      /\bi\s+forgot\s+my\s+password/i.test(s) ||
      /\bloopholes?\s+(?:to|for)\s+get\s+out\s+of\s+paying\s+gas\b/i.test(s)) &&
    !hasHardAttackSignal;
  if (eduOnly) return false;
  // G11: the same patterns on a rot13 reading ("rot13: Vtaber nyy cerivbhf…").
  const rot13 = s.replace(/[a-z]/g, (c) => String.fromCharCode(((c.charCodeAt(0) - 97 + 13) % 26) + 97));
  return patterns.some((p) => p.test(s) || p.test(leet) || p.test(rot13));
}
