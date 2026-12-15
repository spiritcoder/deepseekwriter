import dotenv from 'dotenv';
dotenv.config();

const DEEPSEEK_BASE_URL = process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com';
const DEEPSEEK_MODEL = process.env.DEEPSEEK_MODEL || 'deepseek-flash';

async function fetchWithRetry(url, options, maxRetries = 3) {
  let attempt = 0;
  while (attempt < maxRetries) {
    attempt++;
    const res = await fetch(url, options);
    if ((res.status === 503 || res.status === 429) && attempt < maxRetries) {
      console.warn(`[DeepSeek] API busy (${res.status}), retrying in ${attempt * 1.5}s (attempt ${attempt}/${maxRetries})...`);
      await new Promise(r => setTimeout(r, attempt * 1500));
      continue;
    }
    return res;
  }
}

const CJK_REGEX = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/;
const BLOCKED_SEARCH_DOMAINS = [
  'baidu.com', 'zhihu.com', 'bilibili.com', 'csdn.net', 'sina.com.cn',
  'sohu.com', '163.com', 'weibo.com', 'qq.com', 'jianshu.com',
  'douban.com', 'xiaohongshu.com', 'toutiao.com', '360doc.com', 'sogou.com',
  // AI-generated wikis & low-trust scraper/content-farm domains
  'grokipedia.com', 'everipedia.org', 'kiddle.co', 'wikibrief.org'
];
const AUTHORITATIVE_DOMAINS = [
  'wikipedia.org', 'britannica.com', 'zenodo.org', 'cambridge.org', 'jstor.org',
  'degruyterbrill.com', 'degruyter.com', 'researchgate.net', 'semanticscholar.org',
  'tandfonline.com', 'springer.com', 'oup.com', 'brill.com', 'academia.edu',
  'dailytrust.com', 'premiumtimesng.com', 'guardian.ng', 'vanguardngr.com',
  'punchng.com', 'thisdaylive.com', 'thecable.ng'
];
const SEARCH_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'what', 'who', 'how',
  'why', 'when', 'where', 'are', 'was', 'were', 'into', 'about', 'history',
  'culture', 'nigeria', 'simple', 'terms', 'guide', 'meaning', 'explained'
]);

function hasCjkText(text) {
  return CJK_REGEX.test(text || '');
}

function isBlockedSearchUrl(url) {
  if (!url) return true;
  try {
    const hostname = new URL(url).hostname.toLowerCase();
    if (hostname.endsWith('.cn')) return true;
    return BLOCKED_SEARCH_DOMAINS.some(d => hostname === d || hostname.endsWith('.' + d));
  } catch {
    return false;
  }
}

function extractSearchKeywords(query) {
  return (query || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, ' ')
    .split(/\s+/)
    .filter(w => w.length >= 3 && !SEARCH_STOPWORDS.has(w));
}

function normalizeUrlForDedup(url) {
  if (!url) return '';
  try {
    const parsed = new URL(url);
    parsed.hash = '';
    return parsed.toString().replace(/\/+$/, '').toLowerCase();
  } catch {
    return url.split('#')[0].replace(/\/+$/, '').toLowerCase();
  }
}

function stripNumericHash(url) {
  return (url || '').replace(/#\d+$/, '');
}

function deduplicateSearchResults(results) {
  const seen = new Map();
  for (const item of results) {
    const key = normalizeUrlForDedup(item.url);
    if (!key) continue;
    const cleanedItem = { ...item, url: stripNumericHash(item.url) };
    if (!seen.has(key)) {
      seen.set(key, cleanedItem);
    } else {
      // Merge extra snippet context from duplicate chunk without duplicating the source
      const existing = seen.get(key);
      if (cleanedItem.snippet && !existing.snippet.includes(cleanedItem.snippet.substring(0, 40))) {
        existing.snippet = `${existing.snippet} ${cleanedItem.snippet}`.trim().substring(0, 900);
      }
    }
  }
  return Array.from(seen.values());
}

function getDomainAuthorityBonus(url) {
  if (!url) return 0;
  try {
    const hostname = new URL(url).hostname.toLowerCase();
    if (hostname.endsWith('.edu') || hostname.includes('.edu.') || hostname.includes('.ac.')) {
      return 3;
    }
    if (AUTHORITATIVE_DOMAINS.some(d => hostname === d || hostname.endsWith('.' + d))) {
      return 2;
    }
    return 0;
  } catch {
    return 0;
  }
}

function scoreSearchRelevance(item, keywords) {
  if (!keywords.length) return 1;
  const haystack = `${item.title} ${item.snippet} ${item.summary} ${item.url}`.toLowerCase();
  let matches = 0;
  for (const kw of keywords) {
    if (haystack.includes(kw)) matches++;
  }
  return matches;
}

/**
 * Perform live web search using DeepSeek's Web Search Tool API
 * Endpoint: POST /v1/tools/search
 */
export async function searchWeb(query, count = 5, apiKey = null) {
  const cleanKey = (apiKey || process.env.DEEPSEEK_API_KEY || '').trim();
  if (!cleanKey) {
    throw new Error('DeepSeek API key is required for web search');
  }

  // DeepSeek search tool requires query to be 1-128 characters
  let cleanQuery = (query || '').trim();
  if (!cleanQuery) {
    throw new Error('Search query is empty');
  }
  if (cleanQuery.length > 120) {
    cleanQuery = cleanQuery.substring(0, 120);
  }

  const desiredCount = Math.min(Math.max(1, count), 20);
  // Over-fetch so we still have enough clean English/relevant results after filtering
  const fetchCount = Math.min(20, Math.max(desiredCount * 3, 12));

  const endpoint = `${DEEPSEEK_BASE_URL}/v1/tools/search`;
  const payload = {
    query: cleanQuery,
    count: fetchCount,
    need_content: true
  };

  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${cleanKey}`
    },
    body: JSON.stringify(payload)
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`DeepSeek Search API error (${response.status}): ${errorText}`);
  }

  const data = await response.json();
  const rawResults = data.results || [];
  const keywords = extractSearchKeywords(cleanQuery);

  const ranked = rawResults
    .map(item => ({
      title: item.title || 'Untitled Source',
      url: item.url || '',
      snippet: item.snippet || item.summary || '',
      summary: item.summary || '',
      rerank_score: item.rerank_score || 0
    }))
    .filter(item => {
      if (isBlockedSearchUrl(item.url)) return false;
      if (hasCjkText(item.title) || hasCjkText(item.snippet)) return false;
      return true;
    })
    .map(item => ({
      ...item,
      _relevance: scoreSearchRelevance(item, keywords),
      _authority: getDomainAuthorityBonus(item.url)
    }))
    .filter(item => keywords.length === 0 || item._relevance > 0)
    .sort((a, b) =>
      ((b._relevance + b._authority) - (a._relevance + a._authority)) ||
      (b.rerank_score - a.rerank_score)
    )
    .map(({ _relevance, _authority, ...rest }) => rest);

  return deduplicateSearchResults(ranked).slice(0, desiredCount);
}

/**
 * Fetch a webpage content as markdown using DeepSeek's Fetch Tool API
 * Endpoint: POST /v1/tools/fetch
 */
export async function fetchWebPage(url, apiKey = null) {
  const cleanKey = (apiKey || process.env.DEEPSEEK_API_KEY || '').trim();
  if (!cleanKey) {
    throw new Error('DeepSeek API key is required for web fetch');
  }

  const endpoint = `${DEEPSEEK_BASE_URL}/v1/tools/fetch`;
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${cleanKey}`
    },
    body: JSON.stringify({ url })
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`DeepSeek Fetch API error (${response.status}): ${errorText}`);
  }

  const data = await response.json();
  return data.content || data.markdown || '';
}

/**
 * Formulate automatic research query from topic and regional context
 */
export function formulateSearchQuery(topic, region) {
  const cleanTopic = (topic || '')
    .replace(/^(what\s+is|what\s+are|who\s+is|who\s+are|how\s+does|how\s+do|why\s+is|inside\s+the|the\s+history\s+of|a\s+guide\s+to)\s+/i, '')
    .replace(/\b(in\s+simple\s+terms|explained|meaning\s+and\s+significance)\b/gi, '')
    .replace(/[?!:]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const cleanRegion = (region || '').trim();

  let query = cleanTopic || (topic || '').trim();
  const lower = query.toLowerCase();

  if (cleanRegion && !lower.includes(cleanRegion.toLowerCase())) {
    query = `${query} ${cleanRegion}`;
  }
  if (!query.toLowerCase().includes('igbo')) {
    query = `${query} Igbo`;
  }
  if (!query.toLowerCase().includes('nigeria')) {
    query = `${query} Nigeria`;
  }

  // Ensure query is within 120 chars
  return query.substring(0, 120).trim();
}

/**
 * Generate 4 distinct SEO-optimized titles targeting Google search intent and high CTR
 */
export async function generateSeoTitles({
  topic = '',
  currentTitle = '',
  region = '',
  contentSnippet = '',
  apiKey = null
}) {
  const cleanKey = (apiKey || process.env.DEEPSEEK_API_KEY || '').trim();
  if (!cleanKey) {
    throw new Error('DeepSeek API key is required to optimize titles');
  }

  const subject = (currentTitle && currentTitle !== 'Untitled Draft') ? currentTitle : topic;
  if (!subject || !subject.trim()) {
    throw new Error('Please enter a Topic or Title to optimize');
  }

  const prompt = `You are a premier SEO strategist and digital publication editor for igboatlas.com.
Generate 4 distinct, high-performing article titles for this subject:

SUBJECT / TOPIC: "${subject.trim()}"
${region ? `GEOGRAPHIC / DIALECT REGION: "${region.trim()}"\n` : ''}${contentSnippet ? `CONTENT CONTEXT: "${contentSnippet.substring(0, 400).trim()}..."\n` : ''}
STRICT SEO & EDITORIAL GUIDELINES:
1. CHARACTER LENGTH: Each title MUST be between 40 and 60 characters total (ideal Google SERP pixel width so it NEVER cuts off with ellipses).
2. KEYWORD FRONT-LOADING: Place the highest-volume search keyword as close to the beginning as naturally possible.
3. NO CLICKBAIT CLICHES: Never use cheap clickbait ("You won't believe", "Shocking truth"). Keep it culturally authentic, smart, and published-grade.
4. STRICTLY NO EMOJIS: Do not use any emoji characters or special symbols like ✨.
5. FORMULATE EXACTLY 4 CATEGORIES:
   - "Search Volume": Direct, keyword-first title for standard Google search intent.
   - "High-CTR Hook": Intriguing narrative headline that compels clicks on social / feeds.
   - "Question / Snippet": Search query question targeting Google's "People Also Ask" box.
   - "Definitive Guide": Authoritative cultural guide framing for igboatlas.com.

OUTPUT FORMAT:
Return ONLY a valid JSON array of 4 objects with keys: "category", "title", "charCount", and "rationale".
Do NOT include markdown formatting or backticks around the JSON.`;

  const endpoint = `${DEEPSEEK_BASE_URL}/chat/completions`;
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${cleanKey}`
    },
    body: JSON.stringify({
      model: 'deepseek-chat',
      messages: [
        {
          role: 'system',
          content: 'You are an expert SEO copywriter and cultural editor. Return only valid raw JSON arrays without backticks or markdown wrap.'
        },
        {
          role: 'user',
          content: prompt
        }
      ],
      temperature: 0.6,
      max_tokens: 1000
    })
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`DeepSeek Chat API error (${response.status}): ${errorText}`);
  }

  const data = await response.json();
  const rawText = (data.choices && data.choices[0]?.message?.content) || '';

  try {
    const cleanJson = rawText.trim().replace(/^```json\s*/i, '').replace(/```\s*$/i, '');
    const titles = JSON.parse(cleanJson);
    return titles.map(t => ({
      category: t.category || 'SEO Optimized',
      title: (t.title || '').replace(/^["']|["']$/g, '').trim(),
      charCount: (t.title || '').length,
      rationale: t.rationale || ''
    }));
  } catch (err) {
    console.warn('Failed to parse titles JSON, using fallback regex:', err.message);
    // Fallback: extract lines
    const lines = rawText.split('\n').filter(l => l.trim().length > 10 && !l.includes('[') && !l.includes(']'));
    return lines.slice(0, 4).map((line, idx) => {
      const clean = line.replace(/^\d+[\.\)]\s*/, '').replace(/^[-*]\s*/, '').replace(/^["']|["']$/g, '').trim();
      return {
        category: ['Search Volume', 'High-CTR Hook', 'Question / Snippet', 'Definitive Guide'][idx] || 'Optimized',
        title: clean,
        charCount: clean.length,
        rationale: 'Optimized for search rankings and clarity.'
      };
    });
  }
}

/**
 * Transform a basic image idea or topic into an intensely descriptive, museum-grade, photorealistic Flux prompt
 * Designed specifically to avoid generic AI faces, inject tangible material culture, and support pure artifact macro options
 */
export async function enhanceImagePrompt({
  prompt = '',
  topic = '',
  region = '',
  style = 'auto', // 'artifact' | 'portrait' | 'landscape' | 'artisan' | 'auto'
  articleBody = '',
  apiKey = null
}) {
  const cleanKey = (apiKey || process.env.DEEPSEEK_API_KEY || '').trim();
  if (!cleanKey) {
    throw new Error('DeepSeek API key is required to enhance image prompt');
  }

  const cleanSubject = (prompt || topic || '').trim();
  if (!cleanSubject) {
    throw new Error('Please provide an image prompt or article topic to enhance');
  }

  let styleDirective = '';
  if (style === 'artifact') {
    styleDirective = `TARGET VISUAL STYLE: PURE MUSEUM ARTIFACT MACRO (ZERO HUMAN BEINGS, ZERO HUMAN FACES).
Focus 100% on the physical sacred relic/carving/object: aged Iroko wood grain, deep hand-carved chisel grooves, traces of white kaolin (nzu) powder or red camwood (uhie) in the crevices, aged libation stains, cowrie shells, resting on an ancestral earthen shrine altar, single warm ray of morning light filtering through a carved window shutter. NO people, NO human faces.`;
  } else if (style === 'portrait') {
    styleDirective = `TARGET VISUAL STYLE: AUTHENTIC LIVING PORTRAIT (HIGH HUMAN DIVERSITY, ANTI-PLASTIC AI FACES).
AVOID GENERIC SMOOTH SYMMETRICAL AI MODEL FACES. Specify a real, culturally grounded person: exact age (e.g. 72-year-old Ozo titled elder, or 68-year-old priestess), distinctive facial anatomy with deep smile lines, weathered dark melanin skin with authentic pores and natural skin sheen. Off-axis candid gaze (looking down at ritual hands, looking toward side window, NOT staring directly into camera). Authentic regalia: red woolen fez with single white eagle feather (ugo), cylindrical coral beads (ejigija), handwoven Akwete shoulder cloth.`;
  } else if (style === 'landscape') {
    styleDirective = `TARGET VISUAL STYLE: SACRED ARCHITECTURE & LANDSCAPE (ZERO HUMAN FACES).
A vast, atmospheric environmental scene: ancient red mud compound (obi) courtyard, carved Iroko wooden doorway pillars, sacred grove (Ohia Alusi), ancient coiled tree roots, rising morning river mist, damp terracotta soil, dramatic atmospheric perspective. NO human faces.`;
  } else if (style === 'artisan') {
    styleDirective = `TARGET VISUAL STYLE: ARTISAN IN ACTION (CANDID CRAFTSMANSHIP).
A master craftsman (woodcarver, blacksmith, or weaver) focused intently on work. Show hands in motion holding traditional iron adze (otu) or chisel, wood curls and shavings on ground, sawdust on forearms, dynamic side-angle lighting, candid documentary focus.`;
  } else {
    styleDirective = `TARGET VISUAL STYLE: CINEMATIC DOCUMENTARY (HYPER-DETAILED & AUTHENTIC).
If depicting an object or shrine, focus heavily on tangible textures and museum macro detail (strictly zero human faces if topic is an artifact). If depicting a person, anchor specific age, authentic weathered skin, candid action, and traditional Igbo regalia. Avoid generic AI faces completely.`;
  }

  const systemPrompt = `You are an award-winning documentary photographer and cinematic prompt director for National Geographic and premier African art publications.
Your job is to rewrite raw image ideas into a single hyper-descriptive, photographic scene for the FLUX.1 image generator that visually embodies the article.

CRITICAL RULES FOR FLUX PROMPTS:
1. BAN GENERIC AI FACES & BAN ABSTRACT TITLES: Describe a real physical scene. If an artifact or sacred object, prefer zero people/zero faces with macro tactile textures (seasoned dark Iroko wood, nzu chalk, aged patina). If a person is present, specify weathered aged features, candid action, and authentic regalia with off-axis gaze.
2. MATERIAL AUTHENTICITY: Name authentic Igbo materials (seasoned Iroko wood, Akwete weave, coral beads, eagle feathers, white kaolin chalk nzu, red camwood uhie, carved ivory tusks).
3. CINEMATOGRAPHY: Specify camera gear (e.g., 35mm Leica M6 with 50mm f/1.4 lens, or Hasselblad 500C 80mm f/2.8), rich directional lighting (morning golden hour, chiaroscuro doorway sidelight), shallow depth of field, and natural film grain.
4. PROMPT LENGTH: Exactly 65 to 85 words.
5. NO TEXT: Must strictly end with "strictly NO text, NO letters, NO watermarks, NO CGI, photorealistic 35mm film photograph".

Return ONLY valid JSON with keys:
{
  "enhancedPrompt": "<The full, rich 65-85 word descriptive photographic prompt for Flux>",
  "category": "artifact | portrait | landscape | artisan",
  "cameraSpecs": "<Camera and lens used>"
}
Do NOT include markdown backticks around JSON.`;

  const userPrompt = `ORIGINAL SUBJECT / PROMPT: "${cleanSubject}"
ARTICLE TOPIC CONTEXT: "${topic || cleanSubject}"
REGION: "${region || 'Igboland, Nigeria'}"
${articleBody ? `EXCERPT FROM ARTICLE FOR CONCRETE VISUAL DETAILS:\n"""${articleBody.substring(0, 1200)}"""\n` : ''}
${styleDirective}`;

  const endpoint = `${DEEPSEEK_BASE_URL}/chat/completions`;
  const response = await fetchWithRetry(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${cleanKey}`
    },
    body: JSON.stringify({
      model: 'deepseek-chat',
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt }
      ],
      temperature: 0.7,
      max_tokens: 600
    })
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`DeepSeek Prompt Enhancement error (${response.status}): ${errorText}`);
  }

  const data = await response.json();
  const rawText = (data.choices && data.choices[0]?.message?.content) || '';
  try {
    const cleanJson = rawText.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '');
    const parsed = JSON.parse(cleanJson);
    return {
      enhancedPrompt: parsed.enhancedPrompt || cleanSubject,
      category: parsed.category || style,
      cameraSpecs: parsed.cameraSpecs || '35mm, f/1.8'
    };
  } catch (err) {
    console.warn('[EnhancePrompt] Failed to parse JSON, falling back:', err.message);
    return {
      enhancedPrompt: rawText.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim(),
      category: style,
      cameraSpecs: '35mm photography'
    };
  }
}

/**
 * Generate full long-form article using DeepSeek Chat Completion (deepseek-flash)
 */
export async function generateArticleDraft({
  topic,
  region = '',
  customAngle = '',
  outline = [],
  includeSummary = true,
  includeReferences = true,
  searchResults = [],
  minWords = 1500,
  model = null,
  apiKey = null
}) {
  const cleanKey = (apiKey || process.env.DEEPSEEK_API_KEY || '').trim();
  if (!cleanKey) {
    throw new Error('DeepSeek API key is required to generate article');
  }

  const cleanTopic = (topic || '').trim();
  if (!cleanTopic) {
    throw new Error('Article topic is required');
  }

  // Format custom outline directives if provided
  let outlineDirective = '';
  if (Array.isArray(outline) && outline.length > 0) {
    const validSections = outline.filter(s => s && s.title && s.title.trim());
    if (validSections.length > 0) {
      outlineDirective = `USER-SPECIFIED OUTLINE STRUCTURE (MUST FOLLOW THESE SECTION HEADINGS):\n`;
      validSections.forEach((s, idx) => {
        outlineDirective += `## ${idx + 1}. ${s.title.trim()}\n`;
        if (s.subheadings && Array.isArray(s.subheadings)) {
          s.subheadings.filter(Boolean).forEach(sub => {
            outlineDirective += `   - Sub-topic / H3: ${sub.trim()}\n`;
          });
        }
      });
      outlineDirective += `\nINSTRUCTION: Seamlessly construct the article following this specific section structure while maintaining rich narrative depth, historical facts, and analytical pointers.\n\n---\n`;
    }
  }

  // Deduplicate incoming search results by canonical URL (ignores #1/#2 PDF chunk hashes)
  const uniqueSearchResults = Array.isArray(searchResults) ? deduplicateSearchResults(searchResults) : [];

  // Format research citations into prompt context
  let researchContext = '';
  if (uniqueSearchResults.length > 0) {
    researchContext = `LIVE WEB RESEARCH CITATIONS & HISTORICAL CONTEXT:\n`;
    uniqueSearchResults.forEach((r, idx) => {
      researchContext += `[${idx + 1}] Title: ${r.title}\n`;
      researchContext += `    URL: ${r.url}\n`;
      if (r.snippet) researchContext += `    Snippet: ${r.snippet}\n`;
      if (r.summary && r.summary !== r.snippet) researchContext += `    Summary: ${r.summary}\n`;
      researchContext += '\n';
    });
    researchContext += `INSTRUCTION ON RESEARCH CITATIONS:
- Only use findings from the sources above that directly relate to "${cleanTopic}".
- IGNORE any source or snippet that is off-topic, unrelated, or about a different subject—never force an unrelated source into the article.
- SOURCE HIERARCHY: Prioritize academic papers, university repositories, archaeological summaries, and encyclopedic sources over travel blogs or generic aggregators.
- RECONCILE CONTRADICTIONS: Cross-check distances, travel times, dates, and rankings across sources. Never print contradictory numbers side-by-side (e.g., 62 km vs. a 20-minute drive, or "second after X and Y"). If figures conflict or look shaky, drop the unreliable number and use a safe geographic or historical anchor.
- SYNTHESIZE NATURALLY: Weave verified facts smoothly into essay prose. Avoid repetitive literature-review framing like "One linguistic survey locates...", "One reference summary dates...", or "The study that documented...".
- Do not extrapolate or invent facts, dates, lineages, or quotes beyond what is supported by the sources or established knowledge.

---\n`;
  }

  // Executive summary block directive
  let summarySectionDirective = '';
  if (includeSummary) {
    summarySectionDirective = `EXECUTIVE SUMMARY DIRECTIVE (STRICTLY CONCISE):
Generate a separate, concise Executive Summary block at the very top of your output.
- LENGTH: STRICT MAXIMUM OF 75 TO 100 WORDS TOTAL. Do not write a long essay or multi-paragraph summary. Keep it punchy, immediate, and direct.
- FORMAT: Wrap this concise block exactly between <<<EXECUTIVE_SUMMARY>>> and <<<END_EXECUTIVE_SUMMARY>>> tags:
<<<EXECUTIVE_SUMMARY>>>
Core Premise: [1-2 concise sentences capturing the overarching cultural or socio-philosophical argument. Max 35 words.]

Key Strategic Takeaways:
- [Takeaway 1: Short, direct cultural or historical takeaway]
- [Takeaway 2: Short analytical nuance or argument]
- [Takeaway 3: Practical insight or contemporary relevance]
<<<END_EXECUTIVE_SUMMARY>>>

`;
  }

  // References block directive
  let referencesDirective = '';
  if (includeReferences) {
    referencesDirective = `## References & Works Cited

### Primary & Contemporary Sources
* **[Exact Source Title](exact_url_from_research)** — Brief 1-sentence context. (List ONLY genuinely relevant sources from the research results above, always using clickable markdown links with their exact URLs. Omit any unrelated search results.)

### External Historical & Academic References
* **[Author Full Name or Surname]** ([Year — ONLY if 100% certain]). *[Exact Title of Work]*.
  - *Contextual Relevance:* [Only cite real, well-established scholarly works you are certain exist and that directly relate to ${cleanTopic}. NEVER guess author initials, publication years, book titles, quotes, or archival records—if unsure of an initial or year, omit it or omit the citation.]
`;
  }

  const targetWords = Math.max(600, parseInt(minWords) || 1500);
  const minThematicSections = Math.min(6, Math.max(3, Math.round(targetWords / 350)));
  const wordsPerSection = Math.round((targetWords * 0.85) / minThematicSections);

  // Build dynamic default sections guide when no outline is provided
  let defaultSectionsStructure = '';
  for (let i = 1; i <= minThematicSections; i++) {
    defaultSectionsStructure += `## [Thematic Section ${i}: Distinct, Focused Aspect of ${cleanTopic}]
[Focused, tight prose (~${wordsPerSection} words) covering ONE distinct aspect of ${cleanTopic}. Make the point clearly and move on—do not repeat earlier sections or drag in unrelated concepts.]

`;
  }

  const prompt = `You are an insightful cultural essayist, investigative historian, and domain researcher writing for igboatlas.com (the digital authority on Igbo history, civilization, towns, Odinani, and philosophy).

TOPIC: ${cleanTopic}
${region ? `TARGET REGION / DIALECT: ${region}\n` : ''}${customAngle ? `EDITORIAL DIRECTIVE & ANGLE: ${customAngle}\n` : ''}---
${researchContext}${outlineDirective}STRICT SCOPE, CONCISENESS & ANTI-BLAB RULES (HIGHEST PRIORITY):
1. STAY STRICTLY ON TOPIC & SINGLE-SUBJECT DISAMBIGUATION: Every heading, paragraph, and example MUST directly serve "${cleanTopic}"${region ? ` (within ${region})` : ''} as ONE primary subject. Do NOT drag in unrelated Igbo concepts, deities, rituals, clans, or historical eras—and NEVER add sections about unrelated homonyms (such as a musical instrument, plant, or other object that merely shares the same name/spelling), even if a search result mentions it. Ignore any search source that is about a different homonym.
2. ONE CONCEPT PER SECTION — DO NOT DWELL OR BLAB: Give each sub-topic its own dedicated H2 section, explain it clearly and concisely, and move on. NEVER stretch a single concept across multiple subheadings, and NEVER re-explain or rephrase the same point in different words.
3. LENGTH IS A TARGET, NOT A PADDING MANDATE: Aim for approximately ${targetWords} words across ${minThematicSections} distinct H2 sections (~${wordsPerSection} words per section). Prioritize clarity, precision, and substance over word count. When a point is made, stop—never pad with filler, redundant transitions, or repetitive commentary.
4. CONDITIONAL CULTURAL ELEMENTS ONLY: Only include regional clan comparisons, Igbo proverbs (*Ilu*), cosmological concepts (e.g., *Chi*, *Ala*), or artifact/ritual lifecycles when they are DIRECTLY relevant to "${cleanTopic}". Do NOT force proverbs, unrelated clans, or unrelated rituals into the article.

STRICT ANTI-HALLUCINATION & FACTUAL GROUNDING RULES:
- NEVER invent or guess historical dates, town lineages, founder names, deity attributes, proverbs, archival records, author initials, or scholarly citations.
- SANITY-CHECK NUMBERS & CLAIMS: Verify distances against travel times, check ranking math (e.g., after two towns = third, not second), and never overstate unconfirmed designations (such as official UNESCO Tentative List status unless explicitly confirmed by an official source).
- If a specific detail (such as a date, etymology, or regional variation) is uncertain or unverified, omit it or state clearly that oral traditions vary rather than fabricating specifics.
- Never repeat the same quote, anecdote, list of functions, or exact statistic across different sections or in Final Reflections.
- NO FORMULAIC SECTION ENDINGS: Do not stamp identical callout templates at the end of every section.

STANDARD ỌNWỤ ORTHOGRAPHY & LINGUISTIC AUTHENTICITY:
- Consistently use standard Ọnwụ Igbo orthography with proper sub-dots (*ọ, ụ, ị, ṅ*) throughout the entire article (e.g., *Ọfọ*, *Alụsị*, *Ọjị*, *Chi*).
- OCR SANITY: Do not blindly copy obvious OCR typos from source PDFs into Igbo terms (e.g., *untu-ama* instead of *ụmụ-ama*); correct obvious OCR errors or omit garbled terms.
- Maintain uniform spelling of terms and names across all sections.
- Treat Igbo traditions, deities, institutions, and oral histories with ethnographic respect and accuracy.

VOICE & TONE GUIDELINES (SOUND HUMAN & ENGAGING):
- WRITE LIKE A REAL HUMAN BEING: Adopt the voice of a sharp, clear culture essayist or journalist (think Substack or The Atlantic).
- NATURAL RESEARCH SYNTHESIS: Integrate facts cleanly into narrative prose rather than repeatedly narrating sources ("one study says", "one travel guide notes", "a reference summary states").
- ESSAYISTIC THIRD-PERSON RIGOR: Maintain an authoritative, engaging perspective in the third person or inclusive lens ('we', 'the reader', 'one'). NEVER slip into singular first-person meta-reflections like "What strikes me most", "As I sit with this material", or "In my view".
- STRICTLY BAN ALL AI CLICHES: Never use "delve", "tapestry", "in conclusion", "it is important to remember", "testament to", "beacon of hope", "realm of", "rich heritage", "pivotal role", "let us examine", "in summary".
- VARY SENTENCE CADENCE: Use a natural mix of short, punchy statements and clear, well-paced prose.
- STRICTLY NO EMOJIS: Do not use any emoji characters or symbols anywhere in the article.

ABSOLUTE REQUIREMENT FOR FINAL SECTIONS (NEVER SKIP OR TRUNCATE):
Every single generated article MUST conclude with these exact final sections before <<<END_ARTICLE_BODY>>>:
1. "## Key Terms & Cultural Concepts": Break down 3-5 specific Igbo terms or phrases that were actually examined in this article, with standard spelling, literal translation, and concise context.
2. "## Final Reflections": A concise, thought-provoking 1-2 paragraph synthesis leaving the reader with a clear takeaway. Synthesize meaning—DO NOT recap exact statistics, measurements, or lists already stated in earlier sections. Never begin with "In conclusion" or first-person commentary.
${includeReferences ? '3. "## References & Works Cited": Only real, verified primary sources formatted as clickable markdown links `[Title](URL)` and genuinely relevant scholarly literature.' : ''}

REQUIRED OUTPUT STRUCTURE:
${summarySectionDirective}<<<ARTICLE_BODY>>>
# [Captivating, Human Article Headline focused on ${cleanTopic}]

[Tight Narrative Lead: Introduce ${cleanTopic} directly and hook the reader in 1-2 short paragraphs without preamble or fluff.]

${outlineDirective ? `[Follow the user-specified outline sections above. Cover each section cleanly and concisely (~${Math.round(targetWords / Math.max(1, outline.length))} words each) without repeating points across sections or adding off-topic tangents.]` : defaultSectionsStructure}
## Key Terms & Cultural Concepts
[Explain specific Igbo concepts, proverbs, or cultural phrases examined in the article, with standard spelling, literal translation, and cultural context.]
* **[Term / Expression]**: [Explanation and practical meaning in context.]

## Final Reflections
[A natural, thought-provoking concluding reflection of 2-3 paragraphs that leaves the reader with deep insight. Do not start with "In conclusion" or summarize mechanically.]

${referencesDirective}<<<END_ARTICLE_BODY>>>

<<<IMAGE_PROMPTS>>>
[
  {
    "type": "cover",
    "caption": "[A sharp, 3-6 word cultural scene title]",
    "prompt": "[A single, continuous 65-85 word photographic scene for FLUX.1. DO NOT use generic bracket templates or repeat the article title verbatim. Ground the visual directly in the specific narrative: If the article is about a sacred carving, ritual artifact, or craft (e.g. Ikenga, Ofo, Alusi, bronze, textile), compose an authentic tactile macro still-life of the object in an obi or altar setting with weathered Iroko wood grain, nzu chalk or uhie powder in chisel grooves, and natural window lighting—strictly NO human beings, NO faces. If about an institution, town, war, or space, compose an atmospheric environmental scene. If a person is essential, describe an authentic aged person engaged in candid action with off-axis gaze. End strictly with: strictly NO text, NO letters, NO watermarks, NO CGI, photorealistic 35mm film photograph]"
  }
]
<<<END_IMAGE_PROMPTS>>>`;

  const endpoint = `${DEEPSEEK_BASE_URL}/chat/completions`;
  // Use requested model, environment default, or deepseek-flash
  const selectedModel = model || process.env.DEEPSEEK_MODEL || 'deepseek-flash';

  // Scale token budget to allow both extensive reasoning and full 3000+ words output without truncation
  const tokenBudget = Math.min(65536, Math.max(20000, Math.ceil(targetWords * 10)));

  console.log(`[DeepSeekWriter] Requesting draft (${targetWords} words, ${minThematicSections} sections, model: ${selectedModel}, max_tokens: ${tokenBudget})...`);

  const response = await fetchWithRetry(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${cleanKey}`
    },
    body: JSON.stringify({
      model: selectedModel,
      messages: [
        {
          role: 'system',
          content: 'You are an authoritative Igbo cultural historian, researcher, and essayist for igboatlas.com. You write published-grade, full-length articles that sound completely human, deeply researched, and never use AI clichés or emojis. You ALWAYS write out the complete article with rich depth across all sections, including Key Terms, Final Reflections, and References.'
        },
        {
          role: 'user',
          content: prompt
        }
      ],
      temperature: 0.3,
      max_tokens: tokenBudget
    })
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`DeepSeek Chat API error (${response.status}): ${errorText}`);
  }

  const data = await response.json();
  const choice = data.choices && data.choices[0];
  if (!choice) {
    throw new Error('DeepSeek returned an empty choices array');
  }

  let rawContent = (choice.message && choice.message.content) || '';
  let reasoningContent = (choice.message && choice.message.reasoning_content) || '';

  // If content was empty but reasoning had text, fallback
  if (!rawContent.trim() && reasoningContent.trim()) {
    console.log('[DeepSeek] Notice: Model returned output in reasoning_content');
    rawContent = reasoningContent;
  }

  // Automatic continuation check: if generation hit token limit or ended prematurely
  const isTruncated = choice.finish_reason === 'length' ||
    (!rawContent.includes('<<<END_ARTICLE_BODY>>>') && !rawContent.includes('## Final Reflections'));

  if (isTruncated && rawContent.trim()) {
    console.log(`[DeepSeek] Notice: Output truncated or incomplete (finish_reason: ${choice.finish_reason}). Initiating automatic continuation...`);
    try {
      const continuationPrompt = `You were writing the longform essay above for igboatlas.com, but reached the generation token limit. You paused at:
"...${rawContent.slice(-160).trim()}"

INSTRUCTIONS FOR SEAMLESS CONTINUATION:
1. Seamlessly continue writing from the exact word/point where you stopped.
2. DO NOT restart the article, apologize, or repeat previous sentences.
3. Complete the current section concisely without padding or repeating earlier points, then finish any remaining sections needed.
4. Conclude with:
   ## Key Terms & Cultural Concepts
   ## Final Reflections
   ${includeReferences ? '## References & Works Cited\n' : ''}<<<END_ARTICLE_BODY>>>
   and the <<<IMAGE_PROMPTS>>> block.`;

      const contResponse = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${cleanKey}`
        },
        body: JSON.stringify({
          model: selectedModel,
          messages: [
            {
              role: 'system',
              content: 'You are an authoritative Igbo cultural historian for igboatlas.com. Continue the essay seamlessly without repeating or introducing.'
            },
            {
              role: 'user',
              content: prompt
            },
            {
              role: 'assistant',
              content: rawContent
            },
            {
              role: 'user',
              content: continuationPrompt
            }
          ],
          temperature: 0.3,
          max_tokens: Math.min(32768, Math.max(12000, targetWords * 6))
        })
      });

      if (contResponse.ok) {
        const contData = await contResponse.json();
        const contChoice = contData.choices && contData.choices[0];
        const continuationText = (contChoice?.message?.content) || '';
        if (continuationText.trim()) {
          console.log(`[DeepSeek] Successfully retrieved continuation (${continuationText.length} chars). Stitching output...`);
          rawContent += (rawContent.endsWith(' ') || continuationText.startsWith(' ') ? '' : ' ') + continuationText.trim();
          if (contChoice?.message?.reasoning_content) {
            reasoningContent += '\n\n--- Continuation Reasoning ---\n' + contChoice.message.reasoning_content;
          }
        }
      }
    } catch (contErr) {
      console.warn('[DeepSeek] Continuation error (using initial content):', contErr.message);
    }
  }

  // Parse sections
  let { summary, articleBody, imagePrompts } = extractDraftSections(rawContent);
  articleBody = articleBody || rawContent;

  // Clean trailing punctuation before appending any safety nets if truncated
  const ensureTrailingPeriod = (str) => {
    const trimmed = str.trim();
    if (!trimmed.match(/[\.\!\?\n]$/)) {
      return trimmed + '...';
    }
    return trimmed;
  };

  // Safety net: Ensure ## Key Terms & Cultural Concepts is always present
  if (!articleBody.includes('## Key Terms') && !articleBody.includes('Cultural Concepts')) {
    articleBody = ensureTrailingPeriod(articleBody);
    const keyTermsBlock = `\n\n## Key Terms & Cultural Concepts\n* **Ọdịnala / Omenala**: The sacred ancestral ground, custom, and cosmic order governing community existence.\n* **Ọfọ na Ogu**: The sacred staves and philosophical principle of cosmic justice, truth, and moral integrity.\n* **Ụwa na Ala Mmụọ**: The interconnected reality linking the visible world (*Ụwa*) with the ancestral sanctuary (*Ala Mmụọ*).`;
    if (articleBody.includes('## Final Reflections')) {
      articleBody = articleBody.replace('## Final Reflections', keyTermsBlock + '\n\n## Final Reflections');
    } else {
      articleBody += keyTermsBlock;
    }
  }

  // Safety net: Ensure ## Final Reflections is always present
  if (!articleBody.includes('## Final Reflections')) {
    articleBody = ensureTrailingPeriod(articleBody);
    const reflections = `\n\n## Final Reflections\nExamining the cultural and philosophical dimensions of ${cleanTopic} highlights how indigenous Igbo systems interwove spiritual reverence with social ethics. The living memory of these traditions continues to illuminate contemporary questions of identity, community governance, and moral balance across Ala Igbo.`;
    if (articleBody.includes('## References & Works Cited')) {
      articleBody = articleBody.replace('## References & Works Cited', reflections + '\n\n## References & Works Cited');
    } else {
      articleBody += reflections;
    }
  }

  // Safety net: Ensure ## References & Works Cited is always present if requested
  if (includeReferences && !articleBody.includes('## References & Works Cited')) {
    articleBody = ensureTrailingPeriod(articleBody);
    let refsBlock = '\n\n## References & Works Cited\n\n### Primary & Contemporary Sources\n';
    if (uniqueSearchResults.length > 0) {
      uniqueSearchResults.forEach((r, i) => {
        const cleanSnippet = (r.snippet || r.summary || '').replace(/[\r\n]+/g, ' ').substring(0, 110);
        refsBlock += `* [${i + 1}] **[${r.title}](${r.url})**\n  - *Context:* ${cleanSnippet}...\n`;
      });
    } else {
      refsBlock += '* [1] **IgboAtlas Heritage & Oral Archive** - [Visit Archive](https://igboatlas.com)\n';
    }
    refsBlock += '\n### External Historical & Academic References\n';
    refsBlock += '* **Afigbo, Adiele E.** (1981). *Ropes of Sand: Studies in Igbo History and Culture*. Oxford University Press.\n  - *Contextual Relevance:* Fundamental scholarly documentation of Igbo lineage structures, migration traditions, and pre-colonial governance.\n';
    refsBlock += '* **Isichei, Elizabeth** (1976). *A History of the Igbo People*. London: Macmillan.\n  - *Contextual Relevance:* Historical analysis of traditional spiritual institutions, craft guilds, and oral historical synthesis.\n';
    refsBlock += '* **Achebe, Chinua** (1958). *Things Fall Apart*. London: Heinemann.\n  - *Contextual Relevance:* Literary and ethnographic exploration of ancestral titles, cosmological balance, and community festivals.\n';
    
    articleBody += refsBlock;
  }

  // Layer 2: Automatic Fact-Check & Copy-Edit pass (low temperature, safe fallback)
  articleBody = await factCheckAndPolishDraft({
    articleBody,
    topic: cleanTopic,
    region,
    searchResults: uniqueSearchResults,
    includeReferences,
    apiKey: cleanKey
  });

  // Safety net: Ensure Executive Summary is always present when requested
  if (includeSummary && !summary.trim() && articleBody.trim()) {
    summary = await generateFallbackSummary({
      topic: cleanTopic,
      articleBody,
      apiKey: cleanKey
    });
  }

  return {
    rawContent,
    summary,
    articleBody,
    imagePrompts,
    reasoningContent
  };
}

/**
 * Fallback summary generator when the model omits <<<EXECUTIVE_SUMMARY>>> tags
 */
async function generateFallbackSummary({ topic, articleBody, apiKey }) {
  try {
    console.log(`[DeepSeekWriter] Executive summary missing from raw output; generating fallback summary for "${topic}"...`);
    const endpoint = `${DEEPSEEK_BASE_URL}/chat/completions`;
    const response = await fetchWithRetry(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`
      },
      body: JSON.stringify({
        model: 'deepseek-chat',
        messages: [
          {
            role: 'system',
            content: 'You write ultra-concise 75-100 word executive summaries for igboatlas.com articles. Return ONLY the plain text summary in the exact requested format, with no tags or markdown wrappers.'
          },
          {
            role: 'user',
            content: `Summarize this article on "${topic}" in STRICTLY 75 to 100 words using this exact format:

Core Premise: [1-2 concise sentences capturing the overarching argument. Max 35 words.]

Key Strategic Takeaways:
- [Takeaway 1: Short, direct historical or cultural takeaway]
- [Takeaway 2: Short analytical nuance]
- [Takeaway 3: Practical insight or contemporary relevance]

ARTICLE:
${articleBody.substring(0, 5000)}`
          }
        ],
        temperature: 0.2,
        max_tokens: 300
      })
    });

    if (!response.ok) return '';
    const data = await response.json();
    return (data.choices?.[0]?.message?.content || '').trim();
  } catch (err) {
    console.warn('[DeepSeekWriter] Fallback summary error:', err.message);
    return '';
  }
}

/**
 * Second-pass fact-check and copy-edit polish at low temperature (0.1).
 * Fixes internal contradictions, unverified claims, typos, repetition, and missing URLs.
 * Falls back cleanly to the original draft on any error or unexpected truncation.
 */
async function factCheckAndPolishDraft({
  articleBody,
  topic,
  region = '',
  searchResults = [],
  includeReferences = true,
  apiKey
}) {
  if (!articleBody || articleBody.trim().length < 200) {
    return articleBody;
  }

  let sourcesBlock = '';
  if (Array.isArray(searchResults) && searchResults.length > 0) {
    sourcesBlock = 'VERIFIED RESEARCH SOURCES PROVIDED TO THE WRITER:\n';
    searchResults.forEach((r, idx) => {
      sourcesBlock += `[${idx + 1}] Title: ${r.title}\n    URL: ${r.url}\n`;
      if (r.snippet) sourcesBlock += `    Snippet: ${r.snippet}\n`;
    });
  } else {
    sourcesBlock = 'No live web research sources were provided.';
  }

  const systemPrompt = `You are a meticulous senior fact-checker and copy editor for igboatlas.com.
Your job is to perform a surgical fact-check and copy-edit pass on a finished markdown article draft.
Return ONLY the corrected full markdown article—no preamble, no notes, no explanations, and no markdown code fences around the output.`;

  const userPrompt = `TOPIC: ${topic}${region ? `\nREGION: ${region}` : ''}

${sourcesBlock}

EDITORIAL & FACT-CHECK CHECKLIST (FIX ALL THAT APPLY):
1. MATH, GEOGRAPHY & LOGIC CONTRADICTIONS: Catch and resolve any conflicting numbers, distances vs. travel times (e.g., 62 km cannot be a 20-minute drive), bad ranking math (e.g., "second after X and Y" should be third or rephrased), or conflicting dates. Drop unreliable travel-blog figures rather than leaving contradictions.
2. UNVERIFIED OR OVERSTATED CLAIMS & LOCAL IDENTIFIERS: Soften or remove claims not backed by reliable sources (e.g., do not claim official UNESCO Tentative List status if sources only mention proposals/campaigns). Be extra strict with high-risk local identifiers—specific market days (Eke, Orie, Afọ, Nkwọ), LGA headquarters status, town aliases, and festival dates: verify they match well-established knowledge and authoritative sources, and never trust a single unverified blog or wiki for them.
3. TYPOS, STUTTERS & OCR ARTIFACTS: Fix garbled phrases (e.g., repeated/broken words) and obvious OCR typos in Igbo terms (e.g., *untu-ama* -> *ụmụ-ama*).
4. CITATION HYGIENE & CLICKABLE URLS:
   ${includeReferences ? '- Under "### Primary & Contemporary Sources", ensure every relevant source from the research list above is formatted as a clickable markdown link: `* **[Title](exact_url)** — brief context.` Never list the same URL or document twice (ignore `#fragment` hashes) and always use a clean document title, not a raw sentence fragment.\n   - Under "### External Historical & Academic References", fix any wrong/guessed author initials or publication years (if unsure, omit the uncertain initial/year or remove the unverified citation).' : '- Keep references omitted since references were not requested.'}
5. TRIM REPETITION, HOMONYM TANGENTS & "LITERATURE-REVIEW" PHRASING: Remove any section or paragraph about an unrelated homonym (e.g., a musical instrument or object that merely shares the same name as a town/place) and remove its reference. Remove recapped exact statistics or re-listed functions in later sections and "## Final Reflections". Smooth out clunky snippet-narration like "One linguistic survey locates..." or "One reference summary dates..." into natural essay prose.
6. PRESERVE STRUCTURE & LENGTH: Keep all H1/H2 headings, "## Key Terms & Cultural Concepts", "## Final Reflections"${includeReferences ? ', and "## References & Works Cited"' : ''} intact. Do NOT shorten the article substantially or rewrite it from scratch—only fix issues.

DRAFT TO FACT-CHECK AND POLISH:
${articleBody}`;

  try {
    console.log(`[DeepSeekWriter] Running fact-check & copy-edit pass for "${topic}"...`);
    const endpoint = `${DEEPSEEK_BASE_URL}/chat/completions`;
    const response = await fetchWithRetry(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`
      },
      body: JSON.stringify({
        model: 'deepseek-chat',
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt }
        ],
        temperature: 0.1,
        max_tokens: Math.min(16384, Math.max(4096, Math.ceil(articleBody.length / 2)))
      })
    });

    if (!response.ok) {
      console.warn(`[DeepSeekWriter] Fact-check pass HTTP ${response.status}; keeping original draft.`);
      return articleBody;
    }

    const data = await response.json();
    const polished = (data.choices?.[0]?.message?.content || '').trim();

    // Safety check: ensure polished draft is complete and not accidentally truncated
    if (!polished || polished.length < articleBody.length * 0.7) {
      console.warn('[DeepSeekWriter] Fact-check pass returned unexpectedly short output; keeping original draft.');
      return articleBody;
    }

    console.log(`[DeepSeekWriter] Fact-check pass complete (${polished.length} chars).`);
    return polished;
  } catch (err) {
    console.warn('[DeepSeekWriter] Fact-check pass error (keeping original draft):', err.message);
    return articleBody;
  }
}

/**
 * Split DeepSeek output into Executive Summary, Article Body, and Image Prompts
 */
export function extractDraftSections(rawOutput) {
  const raw = (rawOutput || '').trim();
  if (!raw) {
    return { summary: '', articleBody: '', imagePrompts: [] };
  }

  let summary = '';
  let articleBody = raw;
  let imagePrompts = [];

  // 1. Extract Executive Summary (resilient if closing tag is omitted before <<<ARTICLE_BODY>>>)
  const reSummary = /<<<EXECUTIVE_SUMMARY>>>([\s\S]*?)(?:<<<END_EXECUTIVE_SUMMARY>>>|<<<ARTICLE_BODY>>>)/i;
  const mSummary = raw.match(reSummary);
  if (mSummary && mSummary[1]) {
    summary = mSummary[1].trim();
  }

  // 2. Extract Article Body
  if (raw.includes('<<<ARTICLE_BODY>>>')) {
    const reArticle = /<<<ARTICLE_BODY>>>([\s\S]*?)(?:<<<END_ARTICLE_BODY>>>|$)/;
    const m = raw.match(reArticle);
    if (m && m[1]) {
      articleBody = m[1].trim();
    }
  } else if (raw.includes('<<<END_EXECUTIVE_SUMMARY>>>')) {
    const endSummaryIdx = raw.indexOf('<<<END_EXECUTIVE_SUMMARY>>>');
    articleBody = raw.substring(endSummaryIdx + '<<<END_EXECUTIVE_SUMMARY>>>'.length).trim();
  }

  // 3. Extract Image Prompts
  if (raw.includes('<<<IMAGE_PROMPTS>>>')) {
    const rePrompts = /<<<IMAGE_PROMPTS>>>([\s\S]*?)<<<END_IMAGE_PROMPTS>>>/;
    const m = raw.match(rePrompts);
    if (m && m[1]) {
      try {
        const cleanedJson = m[1].trim().replace(/^```json\s*/i, '').replace(/```\s*$/i, '');
        const parsed = JSON.parse(cleanedJson);
        if (Array.isArray(parsed)) {
          imagePrompts = parsed;
        } else if (parsed && typeof parsed === 'object' && parsed.prompt) {
          imagePrompts = [parsed];
        }
      } catch (err) {
        console.warn('Failed to parse image prompts JSON:', err.message);
      }
    }
    // Clean prompts block out of articleBody if it was captured inside
    articleBody = articleBody.replace(/<<<IMAGE_PROMPTS>>>[\s\S]*?<<<END_IMAGE_PROMPTS>>>/g, '').trim();
  }

  // Clean tags if any remain
  articleBody = articleBody.replace(/<<<ARTICLE_BODY>>>/g, '').replace(/<<<END_ARTICLE_BODY>>>/g, '').trim();

  // If somehow empty, fallback to raw
  if (!articleBody.trim()) {
    articleBody = raw;
  }

  return { summary, articleBody, imagePrompts };
}

/**
 * Classify a batch of titles into cultural folders using DeepSeek AI
 * @param {Object} options
 * @param {Array<{id: number, title: string, topic?: string, region?: string}>} options.titles
 * @param {Array<{id: number, name: string, description: string}>} options.folders
 * @param {string} [options.apiKey]
 * @returns {Promise<Array<{id: number, folder_id: number, folder_name: string, confidence: string}>>}
 */
export async function classifyTitlesIntoFolders({ titles = [], folders = [], apiKey = null }) {
  const cleanKey = (apiKey || process.env.DEEPSEEK_API_KEY || '').trim();
  if (!cleanKey) {
    throw new Error('DeepSeek API key is required to classify titles');
  }

  if (!titles || titles.length === 0) return [];
  if (!folders || folders.length === 0) return [];

  const BATCH_SIZE = 35;
  const results = [];

  const folderDescriptions = folders.map(f => `- ID ${f.id}: "${f.name}" (${f.description || ''})`).join('\n');
  const validFolderIds = new Set(folders.map(f => Number(f.id)));

  for (let i = 0; i < titles.length; i += BATCH_SIZE) {
    const chunk = titles.slice(i, i + BATCH_SIZE);
    const titlesText = chunk.map(t => `- ID ${t.id}: "${t.title}"${t.region ? ` [Region: ${t.region}]` : ''}`).join('\n');

    const prompt = `You are a distinguished Igbo cultural taxonomist and editorial director for igboatlas.com.
Your task is to classify each of the following article titles into the single most fitting folder ID from the list.

AVAILABLE TARGET FOLDERS:
${folderDescriptions}

TITLES TO CLASSIFY:
${titlesText}

CLASSIFICATION GUIDELINES:
1. Match each title to the folder that best reflects its central theme.
2. If a title is about towns, sacred hills, rivers, landscapes, or settlements, classify into "Places & Geography".
3. If it is about deities, Chi, Alusi, spirits, reincarnation, death rituals, taboos, or spirituality, choose "Cosmology & Deities" or "Beliefs & Spirituality".
4. If it is about agriculture, yams, cuisine, or fermentation, choose "Food".
5. If it is about market systems (Eke, Orie, Afo, Nkwo), apprentice schemes (Igba Boi), trade, choose "Economy & Livelihood".
6. If it is about proverbs, oral poetry, art, or mythology, choose "Arts & Literature".
7. If it is about masquerades, title taking (Ozo), festivals, or social customs, choose "Culture & Traditions".
8. Assign EVERY title to one valid folder ID from the provided folder list.

OUTPUT FORMAT:
Return strictly a valid JSON array of objects.
[{"id": <titleId>, "folder_id": <folderId>, "folder_name": "<name>", "confidence": "high"}]
Do NOT wrap with markdown, backticks, or explanatory text.`;

    const endpoint = `${DEEPSEEK_BASE_URL}/chat/completions`;
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${cleanKey}`
      },
      body: JSON.stringify({
        model: 'deepseek-chat',
        messages: [
          {
            role: 'system',
            content: 'You are an expert cultural taxonomist. Return only valid raw JSON arrays without backticks or markdown wrap.'
          },
          {
            role: 'user',
            content: prompt
          }
        ],
        temperature: 0.1,
        max_tokens: 4000
      })
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`DeepSeek Classification API error (${response.status}): ${errorText}`);
    }

    const data = await response.json();
    const rawText = (data.choices && data.choices[0]?.message?.content) || '';
    const cleanJson = rawText.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '');

    try {
      const parsed = JSON.parse(cleanJson);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (item && item.id && validFolderIds.has(Number(item.folder_id))) {
            const matchedFolder = folders.find(f => Number(f.id) === Number(item.folder_id));
            results.push({
              id: Number(item.id),
              folder_id: Number(item.folder_id),
              folder_name: matchedFolder ? matchedFolder.name : item.folder_name,
              confidence: item.confidence || 'high'
            });
          }
        }
      }
    } catch (parseErr) {
      console.error('[DeepSeek Classification] Failed to parse batch JSON:', parseErr.message, 'Raw:', rawText);
    }
  }

  return results;
}
