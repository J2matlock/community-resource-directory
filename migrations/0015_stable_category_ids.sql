ALTER TABLE categories ADD COLUMN slug TEXT;
ALTER TABLE categories ADD COLUMN behavior_flags TEXT NOT NULL DEFAULT '[]'
  CHECK (json_valid(behavior_flags) AND json_type(behavior_flags) = 'array');

-- Collapse runs of punctuation, including punctuation in custom names.
-- Reserve custom-<hex> for collisions and names without ASCII letters or digits.
WITH RECURSIVE parts(id, rest, stem) AS (
  SELECT rowid, lower(replace(coalesce(name, ''), '&', ' and ')), '' FROM categories
  UNION ALL
  SELECT id, substr(rest, 2), stem || CASE
    WHEN substr(rest, 1, 1) GLOB '[a-z0-9]' THEN substr(rest, 1, 1)
    WHEN stem = '' OR substr(stem, -1) = '-' THEN ''
    ELSE '-' END
  FROM parts WHERE rest != ''
), names AS (
  SELECT id, rtrim(stem, '-') AS base FROM parts WHERE rest = ''
), ranked AS (
  SELECT id, base, row_number() OVER (PARTITION BY base ORDER BY
    lower(c.name) = replace(base, '-', ' ') DESC, c.name, id) AS n
  FROM names JOIN categories c ON c.rowid = id
)
UPDATE categories AS c SET
  slug = CASE
    WHEN c.name IS NULL THEN 'custom-0' || lower(hex(id))
    WHEN base = '' OR n > 1 OR (base LIKE 'custom-%' AND substr(base, 8) NOT GLOB '*[^a-f0-9]*')
      THEN 'custom-' || lower(hex(c.name))
    ELSE base END,
  behavior_flags = CASE
    WHEN base = 'domestic-violence' THEN '["sensitive","fast_recheck"]'
    WHEN base IN ('crisis','crisis-help') THEN '["crisis","fast_recheck"]'
    WHEN base IN ('food','housing-and-shelter','rent-and-utilities','rent-utility-and-emergency-help')
      THEN '["fast_recheck"]'
    ELSE '[]' END
FROM ranked WHERE c.rowid = ranked.id;

CREATE UNIQUE INDEX IF NOT EXISTS idx_categories_slug ON categories(slug) WHERE slug IS NOT NULL AND slug != '';
