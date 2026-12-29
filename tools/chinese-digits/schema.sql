-- D1 schema for /chinese-digits (binding DIGITS). Apply with:
--   npx wrangler d1 execute chinese-digits --remote --file tools/chinese-digits/schema.sql
CREATE TABLE IF NOT EXISTS writers(id TEXT PRIMARY KEY, split TEXT NOT NULL CHECK(split IN('train','exam')));
CREATE TABLE IF NOT EXISTS samples(id TEXT PRIMARY KEY, writer TEXT NOT NULL REFERENCES writers(id), day TEXT NOT NULL, consent TEXT NOT NULL,
  label INTEGER NOT NULL, answer INTEGER NOT NULL, model TEXT NOT NULL, pointer TEXT NOT NULL, strokes TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS samples_writer ON samples(writer);
CREATE INDEX IF NOT EXISTS samples_day ON samples(day);
-- Random ids voided by a deletion, so a late save cannot bring the data back.
CREATE TABLE IF NOT EXISTS gone(id TEXT PRIMARY KEY);
-- Daily totals only (Taipei day; what = open, write or tap). No ids of any kind.
CREATE TABLE IF NOT EXISTS counts(day TEXT NOT NULL, what TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY(day, what));
-- Hourly counters. k is a salted hash of the IP; the salt is replaced every hour.
CREATE TABLE IF NOT EXISTS hits(k TEXT PRIMARY KEY, hour TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, salt TEXT);
