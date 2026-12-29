// vocabulary coverage stats, ported from
// ransom_note/coverage.py coverage_stats: sql-aggregated,
// insertion order = lemma order so top_words ties and
// artist order match the python scan exactly. runs in a
// worker thread (coverage-worker.js) on cache miss: cold
// coverage is seconds of sqlite aggregation and must not
// block the router event loop for every other tenant.
import { Database } from 'bun:sqlite';

// hand-assembled core probe, verbatim from coverage.py
export const CORE_WORDS = ["i", "you", "he", "she", "it", "we", "they", "me", "him", "her", "us", "them", "my", "your", "his", "its", "our", "their", "mine", "yours", "this", "that", "these", "those", "who", "what", "when", "where", "why", "how", "which", "whose", "whom", "am", "is", "are", "was", "were", "be", "been", "being", "have", "has", "had", "do", "does", "did", "will", "would", "can", "could", "shall", "should", "may", "might", "must", "and", "or", "but", "if", "then", "else", "so", "because", "as", "than", "too", "very", "just", "not", "no", "yes", "all", "any", "some", "none", "one", "two", "three", "first", "last", "other", "another", "same", "a", "an", "the", "of", "at", "by", "for", "with", "about", "into", "through", "after", "over", "between", "out", "against", "during", "without", "before", "under", "around", "among", "to", "from", "up", "down", "in", "on", "off", "again", "once", "here", "there", "now", "always", "never", "often", "sometimes", "today", "tomorrow", "yesterday", "morning", "night", "day", "time", "year", "way", "thing", "man", "woman", "child", "world", "life", "hand", "part", "eye", "place", "week", "case", "point", "government", "company", "system", "program", "question", "work", "play", "government", "number", "night", "point", "home", "water", "room", "mother", "area", "money", "story", "fact", "month", "lot", "right", "study", "book", "word", "business", "issue", "side", "kind", "head", "house", "service", "friend", "father", "power", "hour", "game", "line", "end", "member", "law", "car", "city", "name", "team", "minute", "idea", "body", "back", "parent", "face", "others", "level", "office", "door", "health", "person", "art", "war", "history", "party", "result", "change", "morning", "reason", "research", "girl", "boy", "moment", "air", "teacher", "force", "education", "love", "money", "good", "bad", "big", "small", "happy", "sad", "hot", "cold", "fast", "slow", "easy", "hard", "new", "old", "young", "long", "short", "high", "low", "great", "little", "own", "right", "left", "early", "late", "far", "near", "open", "close", "go", "come", "get", "make", "take", "see", "know", "think", "say", "tell", "give", "find", "feel", "become", "leave", "put", "mean", "keep", "let", "begin", "seem", "help", "talk", "turn", "start", "show", "hear", "run", "move", "live", "bring", "happen", "write", "sit", "stand", "lose", "pay", "meet", "include", "continue", "set", "learn", "change", "lead", "understand", "watch", "follow", "stop", "create", "speak", "read", "allow", "add", "spend", "grow", "walk", "win", "offer", "remember", "consider", "appear", "buy", "wait", "serve", "die", "send", "expect", "build", "stay", "fall", "cut", "reach", "kill", "remain", "eat", "drink", "sleep", "drive", "sing", "dance", "laugh", "cry", "smile", "look", "listen", "speak", "open", "close", "start", "stop", "love", "hate", "want", "need", "like", "wish", "hope", "try", "ask", "answer", "call", "thank", "please", "sorry", "hello", "goodbye", "refrigerator", "kitchen", "bathroom", "bedroom", "school", "hospital", "store", "market", "street", "bridge", "river", "mountain", "ocean", "rain", "snow", "sun", "moon", "star", "fire", "earth", "wind", "tree", "flower", "dog", "cat", "bird", "fish", "horse", "food", "bread", "cheese", "apple", "banana", "coffee", "tea", "beer", "wine", "breakfast", "lunch", "dinner", "hungry", "thirsty", "tired", "sick", "healthy", "strong", "weak", "beautiful", "ugly", "funny", "serious", "quiet", "loud", "bright", "dark", "clean", "dirty", "safe", "dangerous", "ready", "busy", "free", "sure", "true", "false", "real", "photosynthesis", "science", "computer", "phone", "music", "song", "dance", "book", "movie", "game", "ball"];

export function coverageStats(dbPath) {
  const db = new Database(dbPath, { readonly: true });
  try {
    const counts = new Map();
    const confident = new Set();
    for (const row of db.query(
        'select lower(w.lemma) as lemma, count(*) as n,'
        + ' sum(coalesce(w.confidence, 0) >= 0.5) as conf_n'
        + ' from word w where w.lemma is not null'
        + ' group by 1 order by 1').all()) {
      counts.set(row.lemma, row.n);
      if (row.conf_n) confident.add(row.lemma);
    }
    const perArtist = new Map();
    const lemmaArtists = new Map();
    for (const row of db.query(
        'select a.name as artist, lower(w.lemma) as lemma,'
        + ' count(*) as n from word w'
        + ' join artist a on a.id = w.artist_id'
        + ' where w.lemma is not null group by 1, 2'
        + ' order by 2, a.id').all()) {
      let entry = perArtist.get(row.artist);
      if (!entry) {
        entry = { instances: 0, lemmas: [] };
        perArtist.set(row.artist, entry);
      }
      entry.instances += row.n;
      entry.lemmas.push(row.lemma);
      lemmaArtists.set(row.lemma,
        (lemmaArtists.get(row.lemma) || 0) + 1);
    }
    const artists = {};
    for (const [artist, entry] of perArtist)
      artists[artist] = {
        instances: entry.instances,
        unique_words: entry.lemmas.length,
        exclusive_words: entry.lemmas
          .filter((w) => lemmaArtists.get(w) === 1).length,
      };
    const core = [...new Set(CORE_WORDS)].sort();
    const coreHave = core.filter((w) => counts.has(w));
    const coreMissing = core.filter((w) => !counts.has(w));
    const vals = [...counts.values()];
    const top = [...counts.entries()]
      .map(([w, n], i) => [w, n, i])
      .sort((a, b) => b[1] - a[1] || a[2] - b[2])
      .slice(0, 50).map(([w, n]) => [w, n]);
    return {
      total_instances: vals.reduce((a, b) => a + b, 0),
      unique_words: counts.size,
      unique_words_confident: confident.size,
      distribution: {
        singletons: vals.filter((n) => n === 1).length,
        '2_to_4': vals.filter((n) => n >= 2 && n <= 4).length,
        '5_plus': vals.filter((n) => n >= 5).length,
        '10_plus': vals.filter((n) => n >= 10).length,
        '50_plus': vals.filter((n) => n >= 50).length,
      },
      top_words: top,
      artists,
      core_probe: {
        probe_size: core.length,
        have: coreHave.length,
        missing: coreMissing,
        coverage_pct: Math.round(
          1000 * coreHave.length / core.length) / 10,
      },
    };
  } finally {
    db.close();
  }
}
