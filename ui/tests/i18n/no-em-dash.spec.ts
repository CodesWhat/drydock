import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const dir = resolve(process.cwd(), 'src/locales/en');

describe('English copy punctuation', () => {
  it.each(readdirSync(dir).filter((file) => file.endsWith('.json')))(
    '%s uses no em dashes',
    (file) => {
      const lines = readFileSync(resolve(dir, file), 'utf8').split('\n');
      expect(lines.filter((line) => line.includes('\u2014'))).toEqual([]);
    },
  );
});
