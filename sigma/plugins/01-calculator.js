function evalArithmetic(expr) {
  const tokens = String(expr || '').replace(/×/g, '*').replace(/÷/g, '/').match(/\d+(?:\.\d+)?|[+\-*/()%^]/g);
  if (!tokens || tokens.join('').replace(/\s+/g, '') !== String(expr || '').replace(/×/g, '*').replace(/÷/g, '/').replace(/\s+/g, '')) {
    return null;
  }
  let pos = 0;
  const peek = () => tokens[pos];
  const consume = () => tokens[pos++];

  function parsePrimary() {
    const t = peek();
    if (t === '(') {
      consume();
      const v = parseAddSub();
      if (peek() !== ')') throw new Error('Missing closing )');
      consume();
      return v;
    }
    if (t === '-') {
      consume();
      return -parsePrimary();
    }
    if (t === '+') {
      consume();
      return parsePrimary();
    }
    if (t && /^\d+(?:\.\d+)?$/.test(t)) {
      consume();
      return Number(t);
    }
    throw new Error('Invalid expression');
  }

  function parsePower() {
    let left = parsePrimary();
    while (peek() === '^') {
      consume();
      left = Math.pow(left, parsePrimary());
    }
    return left;
  }

  function parseMulDiv() {
    let left = parsePower();
    while (peek() === '*' || peek() === '/' || peek() === '%') {
      const op = consume();
      const right = parsePower();
      if (op === '*') left *= right;
      else if (op === '/') {
        if (right === 0) throw new Error('Division by zero');
        left /= right;
      } else left %= right;
    }
    return left;
  }

  function parseAddSub() {
    let left = parseMulDiv();
    while (peek() === '+' || peek() === '-') {
      const op = consume();
      const right = parseMulDiv();
      left = op === '+' ? left + right : left - right;
    }
    return left;
  }

  const val = parseAddSub();
  if (pos !== tokens.length || !Number.isFinite(val)) return null;
  return Number.isInteger(val) ? val : Number(val.toFixed(6));
}

const UNIT_FACTORS = {
  km: { toBase: 1000, group: 'len', label: 'km' },
  m: { toBase: 1, group: 'len', label: 'm' },
  cm: { toBase: 0.01, group: 'len', label: 'cm' },
  mm: { toBase: 0.001, group: 'len', label: 'mm' },
  mile: { toBase: 1609.344, group: 'len', label: 'miles' },
  miles: { toBase: 1609.344, group: 'len', label: 'miles' },
  ft: { toBase: 0.3048, group: 'len', label: 'ft' },
  feet: { toBase: 0.3048, group: 'len', label: 'ft' },
  kg: { toBase: 1000, group: 'mass', label: 'kg' },
  g: { toBase: 1, group: 'mass', label: 'g' },
  lb: { toBase: 453.59237, group: 'mass', label: 'lbs' },
  lbs: { toBase: 453.59237, group: 'mass', label: 'lbs' }
};

export default {
  name: 'calculator',
  version: '1.0.0',
  description: 'Instant math evaluator, percentage calculator, unit converter, and CGPA converter',
  commands: ['calc 25 * 14', '18% of 500', '5 km to miles', 'cgpa 8.0'],

  async match(input) {
    const clean = input.trim();

    const pctMatch = clean.match(/^(?:what is\s+|calc(?:ulate)?\s+)?(\d+(?:\.\d+)?)\s*%\s+of\s+(\d+(?:\.\d+)?)$/i);
    if (pctMatch) {
      const pct = Number(pctMatch[1]);
      const base = Number(pctMatch[2]);
      const ans = Number(((pct / 100) * base).toFixed(4));
      return { reply: `${pct}% of ${base} is ${ans}.`, action: 'plugin_calc' };
    }

    const cgpaMatch = clean.match(/^cgpa\s+(\d+(?:\.\d+)?)$/i);
    if (cgpaMatch) {
      const cgpa = Number(cgpaMatch[1]);
      if (cgpa > 0 && cgpa <= 10) {
        return { reply: `CGPA ${cgpa} equals approximately ${(cgpa * 9.5).toFixed(1)}% (CBSE/standard 9.5 multiplier) or ${(cgpa * 10).toFixed(1)}% (direct 10x).`, action: 'plugin_cgpa' };
      }
    }

    const unitMatch = clean.match(/^(?:convert\s+)?(-?\d+(?:\.\d+)?)\s*([a-zA-Z]+)\s+(?:to|in)\s+([a-zA-Z]+)$/i);
    if (unitMatch) {
      const val = Number(unitMatch[1]);
      const from = unitMatch[2].toLowerCase();
      const to = unitMatch[3].toLowerCase();
      if ((from === 'c' || from === 'celsius') && (to === 'f' || to === 'fahrenheit')) {
        return { reply: `${val}°C = ${((val * 9) / 5 + 32).toFixed(2)}°F.`, action: 'plugin_convert' };
      }
      if ((from === 'f' || from === 'fahrenheit') && (to === 'c' || to === 'celsius')) {
        return { reply: `${val}°F = ${(((val - 32) * 5) / 9).toFixed(2)}°C.`, action: 'plugin_convert' };
      }
      const f = UNIT_FACTORS[from];
      const t = UNIT_FACTORS[to];
      if (f && t && f.group === t.group) {
        const res = Number(((val * f.toBase) / t.toBase).toFixed(4));
        return { reply: `${val} ${f.label} = ${res} ${t.label}.`, action: 'plugin_convert' };
      }
    }

    const exprMatch = clean.match(/^(?:calc(?:ulate)?|eval(?:uate)?|math|what is)\s+([0-9+\-*/()%^.\s×÷]+)$/i)
      || (/^[\d(][0-9+\-*/()%^.\s×÷]*[+\-*/%^][0-9+\-*/()%^.\s×÷]+$/.test(clean) ? [clean, clean] : null);
    if (exprMatch) {
      try {
        const ans = evalArithmetic(exprMatch[1]);
        if (ans !== null) return { reply: `${exprMatch[1].trim()} = ${ans}`, action: 'plugin_calc' };
      } catch (err) {
        return { reply: `Math error: ${err.message}`, action: 'plugin_calc_error' };
      }
    }

    return null;
  }
};
