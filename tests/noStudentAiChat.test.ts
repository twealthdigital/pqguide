import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test, { describe } from 'node:test';

const SRC = path.resolve(import.meta.dirname, '../src');

// The ONLY place conversational AI UI may live (Step 4 will add it here).
const SUPER_ADMIN_AI_DIR = path.join(SRC, 'features', 'admin', 'super-admin');

const CHAT_PATTERNS: Array<[string, RegExp]> = [
  ['AI chat component/identifier', /\bai[-_ ]?chat\b|\bAiChat\w*|\bchatbot\b|\bChatBot\w*/i],
  ['AI assistant/tutor wording', /\bai[-_ ]?(assistant|tutor|copilot)\b/i],
  ['AI chat API call', /['"`]\/api\/ai(\/|['"`])/],
];

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (/\.(ts|tsx)$/.test(entry.name)) out.push(full);
  }
  return out;
}

describe('No AI chat on student or ordinary administrator interfaces', () => {
  const files = walk(SRC).filter((f) => !f.startsWith(SUPER_ADMIN_AI_DIR + path.sep));

  test('scans a meaningful number of non-super-admin source files', () => {
    assert.ok(files.length > 30, `only ${files.length} files scanned`);
  });

  for (const [label, pattern] of CHAT_PATTERNS) {
    test(`no ${label} outside the super admin feature folder`, () => {
      const hits: string[] = [];
      for (const file of files) {
        const text = fs.readFileSync(file, 'utf8');
        if (pattern.test(text)) hits.push(path.relative(SRC, file));
      }
      assert.deepEqual(hits, []);
    });
  }

  test('no AI chat screen exists in the AppScreen union', () => {
    const types = fs.readFileSync(path.join(SRC, 'core', 'types.ts'), 'utf8');
    const union = types.slice(types.indexOf('export type AppScreen'));
    const block = union.slice(0, union.indexOf(';'));
    assert.doesNotMatch(block, /ai|chat|assistant/i);
  });
});
