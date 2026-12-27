const TAMIL_RX = /[\u0B80-\u0BFF]/;

const LOANWORDS = {
  'சிக்மா': 'sigma',
  'யூடியூப்': 'youtube',
  'யுடியூப்': 'youtube',
  'கூகுள்': 'google',
  'கூகிள்': 'google',
  'குரோம்': 'chrome',
  'பிரேவ்': 'brave',
  'எட்ஜ்': 'edge',
  'வாட்ஸ்அப்': 'whatsapp',
  'வாட்ஸப்': 'whatsapp',
  'இன்ஸ்டாகிராம்': 'instagram',
  'இன்ஸ்டா': 'insta',
  'ஸ்பாட்டிஃபை': 'spotify',
  'ஸ்பாடிஃபை': 'spotify',
  'ஜிமெயில்': 'gmail',
  'நோட்பேட்': 'notepad',
  'கால்குலேட்டர்': 'calculator',
  'ஓபன்': 'open',
  'க்ளோஸ்': 'close',
  'குளோஸ்': 'close',
  'ப்ளே': 'play',
  'பிளே': 'play',
  'பாஸ்': 'pause',
  'ஸ்டாப்': 'stop',
  'ஸ்டார்ட்': 'start',
  'நெக்ஸ்ட்': 'next',
  'சர்ச்': 'search',
  'டைம்': 'time',
  'டேட்': 'date',
  'வால்யூம்': 'volume',
  'மியூட்': 'mute',
  'ஹலோ': 'hello',
  'ஹாய்': 'hi',
  'ஹே': 'hey',
  'ப்ரோ': 'bro',
  'சர்': 'sir',
  'தேங்க்ஸ்': 'thanks',
  'தாங்க்ஸ்': 'thanks',
  'சாரி': 'sorry',
  'செட்டிங்ஸ்': 'settings',
  'மியூசிக்': 'music',
  'சாங்': 'song',
  'சாங்ஸ்': 'songs',
  'வீடியோ': 'video',
  'போன்': 'phone',
  'கால்': 'call',
  'மெசேஜ்': 'message',
  'மெயில்': 'mail',
  'ஈமெயில்': 'email',
  'லாக்': 'lock',
  'ஸ்கிரீன்ஷாட்': 'screenshot',
  'ஸ்கிரீன்': 'screen',
  'வெதர்': 'weather',
  'நியூஸ்': 'news',
  'ஜோக்': 'joke',
  'அலாரம்': 'alarm',
  'டைமர்': 'timer',
  'வெயிட்': 'wait',
  'டிரான்ஸ்கிரிப்ஷன்': 'transcription',
  'லைவ்': 'live',
  'இங்கிலீஷ்': 'english',
  'தங்கிலீஷ்': 'thanglish',
  'தமிழ்': 'tamil',
  'தமிழ்ல': 'tamilla',
  'இங்கிலீஷ்ல': 'englishla',
  'தங்கிலீஷ்ல': 'thanglishla',
  'ஒன்லி': 'only',
  'அண்ட்': 'and',
  'ஆன்': 'on',
  'ஆஃப்': 'off'
};

const VOWELS = {
  'அ': 'a',
  'ஆ': 'aa',
  'இ': 'i',
  'ஈ': 'ee',
  'உ': 'u',
  'ஊ': 'oo',
  'எ': 'e',
  'ஏ': 'e',
  'ஐ': 'ai',
  'ஒ': 'o',
  'ஓ': 'o',
  'ஔ': 'au'
};

const CONSONANTS = {
  'க': 'k',
  'ங': 'ng',
  'ச': 's',
  'ஞ': 'nj',
  'ட': 'd',
  'ண': 'n',
  'த': 'th',
  'ந': 'n',
  'ன': 'n',
  'ப': 'p',
  'ம': 'm',
  'ய': 'y',
  'ர': 'r',
  'ல': 'l',
  'வ': 'v',
  'ழ': 'zh',
  'ள': 'l',
  'ற': 'r',
  'ஜ': 'j',
  'ஷ': 'sh',
  'ஸ': 's',
  'ஹ': 'h'
};

const MATRAS = {
  '\u0BBE': 'a',
  '\u0BBF': 'i',
  '\u0BC0': 'ee',
  '\u0BC1': 'u',
  '\u0BC2': 'oo',
  '\u0BC6': 'e',
  '\u0BC7': 'e',
  '\u0BC8': 'ai',
  '\u0BCA': 'o',
  '\u0BCB': 'o',
  '\u0BCC': 'au'
};

const PULLI = '\u0BCD';
const AYTHAM = '\u0B83';

export function hasTamilScript(text) {
  return TAMIL_RX.test(String(text || ''));
}

function tokenizeTamilWord(word) {
  const units = [];
  for (let i = 0; i < word.length; i++) {
    const ch = word[i];
    if (ch === 'ஶ' && word[i + 1] === PULLI && word[i + 2] === 'ர' && word[i + 3] === '\u0BC0') {
      units.push({ raw: 'sri', done: true });
      i += 3;
      continue;
    }
    if (ch === 'ஸ' && word[i + 1] === PULLI && word[i + 2] === 'ர' && word[i + 3] === '\u0BC0') {
      units.push({ raw: 'sri', done: true });
      i += 3;
      continue;
    }
    if (ch === 'க' && word[i + 1] === PULLI && word[i + 2] === 'ஷ') {
      const next = word[i + 3];
      if (next === PULLI) {
        units.push({ base: 'ksh', matra: '', isPulli: true });
        i += 3;
      } else if (MATRAS[next] !== undefined) {
        units.push({ base: 'ksh', matra: MATRAS[next], isPulli: false });
        i += 3;
      } else {
        units.push({ base: 'ksh', matra: 'a', isPulli: false });
        i += 2;
      }
      continue;
    }
    if (ch === AYTHAM && word[i + 1] === 'ப') {
      const next = word[i + 2];
      if (next === PULLI) {
        units.push({ base: 'f', matra: '', isPulli: true });
        i += 2;
      } else if (MATRAS[next] !== undefined) {
        units.push({ base: 'f', matra: MATRAS[next], isPulli: false });
        i += 2;
      } else {
        units.push({ base: 'f', matra: 'a', isPulli: false });
        i += 1;
      }
      continue;
    }
    if (VOWELS[ch] !== undefined) {
      units.push({ vowel: VOWELS[ch] });
      continue;
    }
    if (CONSONANTS[ch] !== undefined) {
      const next = word[i + 1];
      if (next === PULLI) {
        units.push({ base: ch, matra: '', isPulli: true });
        i += 1;
      } else if (MATRAS[next] !== undefined) {
        units.push({ base: ch, matra: MATRAS[next], isPulli: false });
        i += 1;
      } else {
        units.push({ base: ch, matra: 'a', isPulli: false });
      }
      continue;
    }
    if (ch === '\u0B82') {
      units.push({ raw: 'm', done: true });
      continue;
    }
    if (!TAMIL_RX.test(ch)) {
      units.push({ raw: ch, done: true });
    }
  }
  return units;
}

function transliterateTamilWord(word) {
  if (!hasTamilScript(word)) return word;
  const direct = LOANWORDS[word];
  if (direct) return direct;

  const units = tokenizeTamilWord(word);
  let out = '';

  for (let i = 0; i < units.length; i++) {
    const u = units[i];
    const prev = units[i - 1];
    const next = units[i + 1];

    if (u.done) {
      out += u.raw;
      continue;
    }
    if (u.vowel !== undefined) {
      out += u.vowel;
      continue;
    }

    if (u.isPulli) {
      // Absorb nasals & geminates cleanly into the following consonant
      if (u.base === 'ங' && next?.base === 'க') {
        out += 'ng';
        continue;
      }
      if (u.base === 'ஞ' && next?.base === 'ச') {
        out += 'nj';
        continue;
      }
      if (u.base === 'ண' && next?.base === 'ட') {
        out += 'nd';
        continue;
      }
      if (u.base === 'ந' && next?.base === 'த') {
        out += 'ndh';
        continue;
      }
      if (u.base === 'ன' && next?.base === 'ற') {
        out += 'ndr';
        continue;
      }
      if (u.base === 'ம' && next?.base === 'ப') {
        out += 'mb';
        continue;
      }
      if (u.base === 'த' && next?.base === 'த') {
        continue;
      }
      if (u.base === 'ச' && next?.base === 'ச') {
        out += 'c';
        continue;
      }
      if (u.base === 'ற' && next?.base === 'ற') {
        out += 't';
        continue;
      }
      if (u.base === 'ட' && next?.base === 'ட') {
        out += 't';
        continue;
      }
      out += CONSONANTS[u.base] ?? u.base;
      continue;
    }

    const vowelPart = u.matra;

    if (prev?.isPulli) {
      if (prev.base === 'ங' && u.base === 'க') {
        out += vowelPart;
        continue;
      }
      if (prev.base === 'ஞ' && u.base === 'ச') {
        out += vowelPart;
        continue;
      }
      if (prev.base === 'ண' && u.base === 'ட') {
        out += vowelPart;
        continue;
      }
      if (prev.base === 'ந' && u.base === 'த') {
        out += vowelPart;
        continue;
      }
      if (prev.base === 'ன' && u.base === 'ற') {
        out += vowelPart;
        continue;
      }
      if (prev.base === 'ம' && u.base === 'ப') {
        out += vowelPart;
        continue;
      }
      if (prev.base === 'ச' && u.base === 'ச') {
        out += 'h' + vowelPart;
        continue;
      }
      if (prev.base === 'த' && u.base === 'த') {
        out += 'th' + vowelPart;
        continue;
      }
      if (prev.base === 'ற' && u.base === 'ற') {
        out += 'r' + vowelPart;
        continue;
      }
      if (prev.base === 'ட' && u.base === 'ட') {
        out += 't' + vowelPart;
        continue;
      }
      if ((prev.base === 'ண' || prev.base === 'ன') && u.base === 'ப') {
        out += 'b' + vowelPart;
        continue;
      }
    }

    let c = CONSONANTS[u.base] ?? u.base;
    if (u.base === 'க' && i > 0 && !prev?.isPulli) {
      c = 'g';
    } else if (u.base === 'ட' && i === 0) {
      c = 't';
    } else if (u.base === 'த') {
      c = i === 0 ? 'th' : prev?.isPulli ? 'th' : 'dh';
    } else if (u.base === 'ச' && prev?.isPulli && (prev.base === 'ட' || prev.base === 'ற')) {
      c = 'ch';
    }
    out += c + vowelPart;
  }

  return out;
}

export function toThanglish(text) {
  const str = String(text ?? '');
  if (!hasTamilScript(str)) return str;
  return str.replace(/[\u0B80-\u0BFF]+/g, (word) => transliterateTamilWord(word));
}
