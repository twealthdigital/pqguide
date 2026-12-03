/**
 * Picks numbered question lines out of plain text. Only lines that look like
 * numbered questions are used, so nothing is invented from unrelated text.
 */
export function extractQuestionsFromText(text: string, max = 40): string[] {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter((l) => l.length > 10);
  return lines
    .filter((l) =>
      /^(q\s?\d+|question\s+(one|two|three|four|five|six|seven|eight|nine|ten|\d+)|\d{1,2}\s?[.)])/i.test(
        l
      )
    )
    .slice(0, max);
}
