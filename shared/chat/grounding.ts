const UNIT_PATTERN = /(\d+(?:\.\d+)?)\s*(일|주|개월|년|시간|분|퍼센트|%|배|명|세|원|회)/g;
// 한글 수사 뒤에 단위가 붙은 경우만 수량으로 봅니다("백분의 50", "삼십일"). "명백한"·"추천" 같은 낱말은 걸리지 않게 합니다.
const HANGUL_QUANTITY = /(십오|삼십|이십|사십|오십|육십|칠십|팔십|구십|백|천)\s*(일|주|개월|년|시간|분|퍼센트|%|배|명|세|원|회)/;

export type NumberUnit = { number: string; unit: string };

export function normalizeEvidence(text: string): string {
  return text.replace(/\s+/g, "");
}

export function extractNumberUnits(text: string): NumberUnit[] {
  const found: NumberUnit[] = [];
  const pattern = new RegExp(UNIT_PATTERN.source, "g");
  for (const match of text.matchAll(pattern)) {
    const unit = match[2] === "퍼센트" ? "%" : match[2];
    found.push({ number: match[1], unit });
  }
  return found;
}

export function containsHangulQuantity(text: string): boolean {
  return HANGUL_QUANTITY.test(text);
}

export function answerIsGrounded(answer: string, evidence: string): boolean {
  const compact = normalizeEvidence(evidence);
  return extractNumberUnits(answer).every((item) => {
    const glued = `${item.number}${item.unit}`;
    if (compact.includes(glued)) return true;
    if (item.unit === "%" && compact.includes(`${item.number}퍼센트`)) return true;
    // 조문은 비율을 "100분의 70"으로 씁니다. 모델이 "70%"로 옮겨도 같은 값이면 근거로 인정합니다.
    if (item.unit === "%" && compact.includes(`100분의${item.number}`)) return true;
    return false;
  });
}

export function normalizeArticleNo(value: string): string {
  const match = value.match(/제\d+조(?:의\d+)?/);
  return match ? match[0] : value.trim();
}

export function articlesAllowed(claimed: string[], allowed: string[]): boolean {
  if (claimed.length === 0) return false;
  return claimed.map(normalizeArticleNo).every((article) => allowed.includes(article));
}

// 조문에 없는 해석·관계를 덧붙이는 표현(12-18 회귀 R7: "점심시간은 이 휴게시간에 포함됩니다").
// stem이 근거 조문에 있으면 조문이 직접 말한 것이므로 남깁니다.
const INFERENCE_MARKERS: Array<{ pattern: RegExp; stem: string | null }> = [
  { pattern: /포함(됩니다|된다|돼요|돼|되어|되며|되고|되는)/, stem: "포함" },
  { pattern: /간주/, stem: "간주" },
  // 근로기준법은 "~로 본다"를 직접 씁니다(제24·27·50·60·61조). 조문에 있으면 남깁니다.
  { pattern: /(으로|로)\s*(봅니다|본다|봐요|볼\s*수\s*있)/, stem: "로본다" },
  { pattern: /일반적으로|통상적으로|보통은|대부분의?\s/, stem: null },
  { pattern: /(의미|뜻)(합니다|한다|해요)/, stem: null },
];

export function splitSentences(text: string): string[] {
  return text
    .split(/(?<=[.!?。])\s+|\n+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** 근거 조문에 없는 해석 문장을 뺀 답과 뺀 문장 목록을 돌려줍니다. */
export function dropUnsupportedSentences(answer: string, evidence: string): { text: string; dropped: string[] } {
  const compact = normalizeEvidence(evidence);
  const kept: string[] = [];
  const dropped: string[] = [];
  for (const sentence of splitSentences(answer)) {
    const unsupported = INFERENCE_MARKERS.some(
      (marker) => marker.pattern.test(sentence) && (marker.stem === null || !compact.includes(marker.stem)),
    );
    if (unsupported) dropped.push(sentence);
    else kept.push(sentence);
  }
  // 지운 문장이 없으면 원래 줄바꿈·목록 모양을 그대로 둡니다.
  return { text: dropped.length === 0 ? answer : kept.join(" "), dropped };
}
