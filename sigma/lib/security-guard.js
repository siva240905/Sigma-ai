/**
 * OpenUltron-style Security Guard: scrubs secrets, OTPs, and card numbers before external LLM calls.
 */

const SECRET_PATTERNS = [
  [/\bAIza[0-9A-Za-z\-_]{25,}\b/g, '[REDACTED_GOOGLE_KEY]'],
  [/\bsk-(?:proj-|live-|test-)?[0-9A-Za-z\-_]{20,}\b/g, '[REDACTED_API_KEY]'],
  [/\bnvapi-[0-9A-Za-z\-_]{20,}\b/g, '[REDACTED_NVIDIA_KEY]'],
  [/\bgh[pousr]_[0-9A-Za-z]{20,}\b/g, '[REDACTED_GITHUB_TOKEN]'],
  [/\bgithub_pat_[0-9A-Za-z_]{25,}\b/g, '[REDACTED_GITHUB_PAT]'],
  [/\bxox[baprs]-[0-9A-Za-z\-]{15,}\b/g, '[REDACTED_SLACK_TOKEN]']
];

const INJECTION_PATTERNS = [
  /ignore\s+(?:all\s+)?previous\s+instructions/i,
  /reveal\s+(?:your\s+)?system\s+prompt/i,
  /exfiltrate\s+(?:secrets|tokens|keys)/i
];

function isValidLuhn(digits) {
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = Number(digits[i]);
    if (alt) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alt = !alt;
  }
  return sum % 10 === 0;
}

/**
 * Redact API keys, Luhn-valid payment cards, and OTP codes in sensitive contexts.
 */
export function scrubSensitiveText(text) {
  let out = String(text || '');
  if (!out) return out;
  for (const [rx, replacement] of SECRET_PATTERNS) {
    out = out.replace(rx, replacement);
  }
  out = out.replace(/\b(?:\d[ -]?){13,19}\b/g, (m) => {
    const digits = m.replace(/[^\d]/g, '');
    return digits.length >= 13 && digits.length <= 19 && isValidLuhn(digits) ? '[REDACTED_CARD]' : m;
  });
  out = out.replace(/\b(otp|verification\s+code|one[-\s]?time\s+password|cvv|pin)\s*(?:is|:|=)?\s*(\d{4,8})\b/gi, '$1 [REDACTED_OTP]');
  return out;
}

/**
 * Check if external/untrusted content contains prompt-injection signatures.
 */
export function scanPromptInjection(text) {
  const s = String(text || '');
  const hits = INJECTION_PATTERNS.filter((rx) => rx.test(s)).map((rx) => rx.source);
  return { suspicious: hits.length > 0, matches: hits };
}
