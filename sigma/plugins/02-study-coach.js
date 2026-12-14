const TOPICS = {
  polymorphism: {
    concept: 'Polymorphism (OOP)',
    simple: 'One method/interface behaving differently based on the object or parameters (Compile-time = overloading, Runtime = overriding).',
    example: 'In Java: Animal a = new Dog(); a.sound(); prints "Bark", while Animal b = new Cat(); b.sound(); prints "Meow".',
    trick: 'Poly = Many, Morph = Forms. Overloading = Same class, different params; Overriding = Parent-Child, same signature.'
  },
  normalization: {
    concept: 'Database Normalization (1NF, 2NF, 3NF)',
    simple: 'Organizing tables to cut duplicate data and prevent insert/update/delete bugs.',
    example: 'Instead of repeating student address on every exam row, store Students in one table and Marks linked by student_id.',
    trick: '1NF = Atomic values, 2NF = No partial key dependency, 3NF = No transitive dependency ("Key, whole key, nothing but the key").'
  },
  tcp: {
    concept: 'TCP vs UDP',
    simple: 'TCP checks delivery with ACKs (reliable, ordered); UDP just blasts packets fast without waiting (low latency).',
    example: 'WhatsApp/HTTP use TCP so nothing is lost; live Free Fire / video calls use UDP so lag stays low.',
    trick: 'TCP = Registered Parcel (tracked); UDP = Loudspeaker (fast, no confirmation).'
  },
  rest: {
    concept: 'REST API',
    simple: 'Stateless HTTP rules using URLs for resources and verbs (GET, POST, PUT, DELETE) to exchange JSON.',
    example: 'GET /api/contacts reads contacts; POST /api/contacts adds a new contact.',
    trick: 'GET = Read, POST = Create, PUT/PATCH = Update, DELETE = Remove.'
  }
};

const MCQS = [
  {
    q: 'Which data structure uses LIFO (Last In First Out)?',
    options: ['A) Queue', 'B) Stack', 'C) Linked List', 'D) Tree'],
    ans: 'b',
    explain: 'Stack pushes and pops from the top (Last In, First Out).'
  },
  {
    q: 'What is the average time complexity of Binary Search on a sorted array of N items?',
    options: ['A) O(N)', 'B) O(N log N)', 'C) O(log N)', 'D) O(1)'],
    ans: 'c',
    explain: 'Each comparison cuts the search range in half -> O(log N).'
  },
  {
    q: 'In SQL, which clause filters grouped rows AFTER GROUP BY?',
    options: ['A) WHERE', 'B) HAVING', 'C) ORDER BY', 'D) DISTINCT'],
    ans: 'b',
    explain: 'WHERE filters individual rows before grouping; HAVING filters aggregated groups.'
  },
  {
    q: 'Which HTTP status code means "Unauthorized / authentication required"?',
    options: ['A) 200', 'B) 401', 'C) 404', 'D) 500'],
    ans: 'b',
    explain: '401 = Unauthorized, 404 = Not Found, 500 = Server Error.'
  }
];

let activeMcq = null;

export default {
  name: 'study-coach',
  version: '1.0.0',
  description: 'Placement prep helper: CONCEPT -> EXPLANATION -> EXAMPLE -> TRICK & PRODESK mock MCQs',
  commands: ['study polymorphism', 'mock mcq', 'answer b', 'springboard plan'],

  async match(input, { settings } = {}) {
    const clean = input.trim();
    const lower = clean.toLowerCase().replace(/[.!?]+$/, '');

    if (/^(?:springboard|study\s+plan|infosys\s+plan)$/i.test(lower)) {
      return {
        reply: 'Infosys Springboard Plan (2 hrs/day): 1h Core Java & OOPs/Spring Boot + 45m React/SQL practice + 15m mock MCQs. Say "mock mcq" to drill now.',
        action: 'plugin_study_plan'
      };
    }

    if (/^(?:mock\s+mcq|prodesk\s+mcq|quiz\s+me)$/i.test(lower)) {
      activeMcq = MCQS[Math.floor(Math.random() * MCQS.length)];
      return {
        reply: `PRODESK Mock MCQ:\n${activeMcq.q}\n${activeMcq.options.join(' | ')}\nReply with: "answer a/b/c/d"`,
        action: 'plugin_mcq'
      };
    }

    const ansMatch = lower.match(/^(?:answer|ans|option)\s+([a-d])$/);
    if (ansMatch && activeMcq) {
      const picked = ansMatch[1];
      const ok = picked === activeMcq.ans;
      const msg = ok
        ? `Correct! (${activeMcq.ans.toUpperCase()}) — ${activeMcq.explain}`
        : `Not quite. Correct answer is ${activeMcq.ans.toUpperCase()} — ${activeMcq.explain}`;
      activeMcq = null;
      return { reply: msg, action: 'plugin_mcq_check' };
    }

    const studyMatch = lower.match(/^(?:study|explain|revision)\s+(.+)$/);
    if (studyMatch) {
      const key = Object.keys(TOPICS).find((k) => studyMatch[1].includes(k));
      if (key) {
        const t = TOPICS[key];
        return {
          reply: `CONCEPT: ${t.concept}\nSIMPLE EXPLANATION: ${t.simple}\nEXAMPLE: ${t.example}\nTRICK: ${t.trick}`,
          action: 'plugin_study_topic'
        };
      }
      // If unknown topic and Gemini is configured, return null so Gemini handles it with saved profile style
      if (!settings?.geminiApiKey) {
        return {
          reply: `Offline study topics ready: ${Object.keys(TOPICS).join(', ')}. Add a Gemini key in Settings for any topic.`,
          action: 'plugin_study_hint'
        };
      }
    }

    return null;
  }
};
