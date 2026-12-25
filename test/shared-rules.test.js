import { describe, it, expect } from 'vitest';
import { legacyNeutralId, neutralId, generatePublicId } from '../src/lib/neutral-id.js';
import { classifySensitiveListing } from '../src/lib/listing-rules.js';

describe('Neutral links and sensitivity', () => {
  it('preserves existing FNV-1a links and generates independent random IDs', () => {
    expect(legacyNeutralId('sample-dv-program')).toBe('h-11vf6b5');
    expect(neutralId('wellspring')).toBe('h-1gvmm8g');
    const id = generatePublicId();
    expect(id).toMatch(/^h-[0-9a-f]{16}$/);
    expect(generatePublicId()).not.toBe(id);
  });

  it('recognizes sensitivity across categories and serialized tags', () => {
    for (const row of [
      { is_sensitive: 1 }, { is_sensitive: true }, { category: 'Domestic Violence' },
      { name: 'DV advocate' }, { organization: 'Relationship Abuse Help' },
      { tags: ['DV'] }, { tags: '["domestic violence"]' }, { description: 'Intimate partner support' },
    ]) expect(classifySensitiveListing(row)).toBe(true);
    expect(classifySensitiveListing({ is_sensitive: 0, category: 'Food' })).toBe(false);
  });
});
