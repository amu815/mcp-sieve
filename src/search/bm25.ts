import { measureToolSchema } from '../tokens.js';
import type { CatalogEntry, McpTool } from '../types.js';

const STOPWORDS = new Set([
  'a',
  'an',
  'and',
  'are',
  'as',
  'at',
  'be',
  'by',
  'for',
  'from',
  'in',
  'into',
  'is',
  'it',
  'of',
  'on',
  'or',
  'that',
  'the',
  'this',
  'to',
  'with',
]);

/**
 * Splits camelCase, PascalCase, acronyms (HTMLParser -> html, parser),
 * snake_case, kebab-case, and punctuation into lowercase subword tokens.
 */
export function tokenizeIdentifier(text: string): string[] {
  if (!text) {
    return [];
  }
  const expanded = text
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2');

  const rawParts = expanded.toLowerCase().split(/[^a-z0-9]+/);
  const result: string[] = [];
  for (const part of rawParts) {
    if (part.length > 0) {
      result.push(part);
    }
  }
  return result;
}

/**
 * Lightweight deterministic English plural/suffix stemmer so queries like
 * "pull requests" match "create_pull_request" and "queries" matches "query".
 */
export function stemToken(token: string): string {
  if (token.length <= 3) {
    return token;
  }
  if (token.endsWith('ies') && token.length > 4) {
    return `${token.slice(0, -3)}y`;
  }
  if (
    (token.endsWith('ches') ||
      token.endsWith('shes') ||
      token.endsWith('xes') ||
      token.endsWith('zes') ||
      token.endsWith('sses')) &&
    token.length > 5
  ) {
    return token.slice(0, -2);
  }
  if (token.endsWith('ing') && token.length > 5) {
    const base = token.slice(0, -3);
    // e.g. running -> run
    if (
      base.length >= 3 &&
      base.charAt(base.length - 1) === base.charAt(base.length - 2)
    ) {
      return base.slice(0, -1);
    }
    return base;
  }
  if (
    token.endsWith('s') &&
    !token.endsWith('ss') &&
    !token.endsWith('us') &&
    !token.endsWith('is') &&
    !token.endsWith('status')
  ) {
    return token.slice(0, -1);
  }
  return token;
}

// Keep this vocabulary small and focused on common MCP tool-search intents.
const SYNONYM_GROUPS = [
  ['pr', 'pull request'],
  ['db', 'database', 'postgres', 'sql'],
  ['msg', 'message'],
  ['screenshot', 'capture'],
].map((group) =>
  group.map((phrase) => tokenizeIdentifier(phrase).map(stemToken)),
);

interface QueryExpansion {
  source: string[];
  rawTerms: string[];
  alternatives: string[][];
}

function expandQuery(tokens: string[]): QueryExpansion[] {
  const stems = tokens.map(stemToken);
  const expansions: QueryExpansion[] = [];
  for (const group of SYNONYM_GROUPS) {
    for (const source of group) {
      const start = stems.findIndex((_, i) =>
        source.every((term, offset) => stems[i + offset] === term),
      );
      if (start === -1) {
        continue;
      }
      expansions.push({
        source,
        rawTerms: tokens.slice(start, start + source.length),
        alternatives: group.filter((phrase) => phrase !== source),
      });
      // Only one expansion per group, even if multiple aliases are queried.
      break;
    }
  }
  return expansions;
}

function summarizeDescription(description?: string): string {
  if (!description) {
    return '';
  }
  const singleLine = description.replace(/\s+/g, ' ').trim();
  const firstSentenceMatch = singleLine.match(/^(.+?[.!?])(?:\s|$)/);
  const candidate = firstSentenceMatch?.[1] ?? singleLine;
  if (candidate.length <= 140) {
    return candidate;
  }
  return `${candidate.slice(0, 137).trimEnd()}...`;
}

export function createCatalogEntry(
  server: string,
  tool: McpTool,
): CatalogEntry {
  const { bytes, tokens } = measureToolSchema(tool);
  const description = tool.description ?? '';
  const requiredArgs = Array.isArray(tool.inputSchema?.required)
    ? tool.inputSchema.required.filter(
        (item): item is string => typeof item === 'string',
      )
    : [];

  return {
    id: `${server}:${tool.name}`,
    server,
    name: tool.name,
    description,
    inputSchema: tool.inputSchema ?? { type: 'object' },
    outputSchema: tool.outputSchema,
    annotations: tool.annotations,
    schemaTokens: tokens,
    schemaBytes: bytes,
    summary: summarizeDescription(description),
    requiredArgs,
  };
}

interface IndexedDocument {
  entry: CatalogEntry;
  idLower: string;
  serverLower: string;
  nameLower: string;
  descriptionLower: string;
  nameTokens: string[];
  allRawTokens: Set<string>;
  termFreq: Map<string, number>;
  docLength: number;
}

export interface SearchOptions {
  server?: string;
  limit?: number;
  readOnlyOnly?: boolean;
}

export interface SearchHit {
  entry: CatalogEntry;
  score: number;
  matchedTerms: string[];
}

/**
 * Zero-dependency in-memory BM25 + identifier-aware search index.
 * Searches hundreds of MCP tools in well under 1 millisecond.
 */
export class ToolSearchIndex {
  public readonly entries: readonly CatalogEntry[];

  private readonly docs: IndexedDocument[] = [];
  private readonly docFreq = new Map<string, number>();
  private readonly byId = new Map<string, CatalogEntry>();
  private readonly byAlias = new Map<string, CatalogEntry>();
  private avgDocLength = 1;

  private readonly k1 = 1.2;
  private readonly b = 0.75;

  constructor(entries: CatalogEntry[]) {
    this.entries = entries;
    this.buildIndex(entries);
  }

  public get size(): number {
    return this.docs.length;
  }

  public getById(idOrAlias: string): CatalogEntry | undefined {
    const trimmed = idOrAlias.trim();
    const direct = this.byId.get(trimmed) ?? this.byAlias.get(trimmed);
    if (direct) {
      return direct;
    }
    const lower = trimmed.toLowerCase();
    return this.byId.get(lower) ?? this.byAlias.get(lower);
  }

  private buildIndex(entries: CatalogEntry[]): void {
    let totalDocLen = 0;
    const bareNameCounts = new Map<string, number>();

    for (const entry of entries) {
      const bareLower = entry.name.toLowerCase();
      bareNameCounts.set(bareLower, (bareNameCounts.get(bareLower) ?? 0) + 1);
    }

    for (const entry of entries) {
      const idLower = entry.id.toLowerCase();
      const alias = `${entry.server}__${entry.name}`;
      const aliasLower = alias.toLowerCase();

      this.byId.set(entry.id, entry);
      this.byId.set(idLower, entry);
      this.byAlias.set(alias, entry);
      this.byAlias.set(aliasLower, entry);

      const bareLower = entry.name.toLowerCase();
      if (bareNameCounts.get(bareLower) === 1) {
        this.byAlias.set(entry.name, entry);
        this.byAlias.set(bareLower, entry);
      }

      const termFreq = new Map<string, number>();
      const allRawTokens = new Set<string>();
      let docLength = 0;

      const addWeightedField = (text: string, weight: number): string[] => {
        const rawTokens = tokenizeIdentifier(text);
        for (const raw of rawTokens) {
          allRawTokens.add(raw);
          if (STOPWORDS.has(raw)) {
            continue;
          }
          const stem = stemToken(raw);
          termFreq.set(stem, (termFreq.get(stem) ?? 0) + weight);
          if (raw !== stem) {
            termFreq.set(raw, (termFreq.get(raw) ?? 0) + weight * 0.6);
          }
          docLength += weight;
        }
        return rawTokens;
      };

      addWeightedField(entry.server, 2.5);
      const nameTokens = addWeightedField(entry.name, 3.8);

      const propKeys = Object.keys(entry.inputSchema?.properties ?? {});
      if (propKeys.length > 0) {
        addWeightedField(propKeys.join(' '), 1.8);
      }

      addWeightedField(entry.description, 1.0);

      for (const term of termFreq.keys()) {
        this.docFreq.set(term, (this.docFreq.get(term) ?? 0) + 1);
      }

      const safeLen = Math.max(1, docLength);
      totalDocLen += safeLen;

      this.docs.push({
        entry,
        idLower,
        serverLower: entry.server.toLowerCase(),
        nameLower: bareLower,
        descriptionLower: entry.description.toLowerCase(),
        nameTokens,
        allRawTokens,
        termFreq,
        docLength: safeLen,
      });
    }

    this.avgDocLength =
      this.docs.length > 0 ? totalDocLen / this.docs.length : 1;
  }

  private idf(term: string): number {
    const n = this.docs.length;
    const df = this.docFreq.get(term) ?? 0;
    if (df === 0 || n === 0) {
      return 0;
    }
    return Math.log(1 + (n - df + 0.5) / (df + 0.5));
  }

  public search(query: string, options: SearchOptions = {}): SearchHit[] {
    const limit = Math.max(1, Math.min(options.limit ?? 8, 100));
    const serverFilter = options.server?.trim().toLowerCase();
    const readOnlyOnly = options.readOnlyOnly === true;

    const trimmedQuery = query.trim();
    const queryLower = trimmedQuery.toLowerCase();

    if (trimmedQuery.length === 0 || trimmedQuery === '*') {
      const results: SearchHit[] = [];
      for (const doc of this.docs) {
        if (serverFilter && doc.serverLower !== serverFilter) {
          continue;
        }
        if (readOnlyOnly && doc.entry.annotations?.readOnlyHint !== true) {
          continue;
        }
        results.push({
          entry: doc.entry,
          score: 1,
          matchedTerms: [],
        });
      }
      results.sort((a, b) => a.entry.id.localeCompare(b.entry.id));
      return results.slice(0, limit);
    }

    const rawQueryTokens = tokenizeIdentifier(trimmedQuery);
    const filteredTokens = rawQueryTokens.filter((t) => !STOPWORDS.has(t));
    const queryTokens =
      filteredTokens.length > 0 ? filteredTokens : rawQueryTokens;

    const queryPairs = queryTokens.map((raw) => ({
      raw,
      stem: stemToken(raw),
    }));

    const expansions = expandQuery(queryTokens);
    const hits: SearchHit[] = [];

    for (const doc of this.docs) {
      if (serverFilter && doc.serverLower !== serverFilter) {
        continue;
      }
      if (readOnlyOnly && doc.entry.annotations?.readOnlyHint !== true) {
        continue;
      }

      let score = 0;
      const matchedTerms: string[] = [];
      let matchedNameTokenCount = 0;

      // Exact full ID or tool name boost
      if (doc.idLower === queryLower) {
        score += 60;
      } else if (doc.nameLower === queryLower) {
        score += 35;
      } else if (doc.idLower.includes(queryLower) && queryLower.length >= 3) {
        score += 10;
      }

      for (const { raw, stem } of queryPairs) {
        let termMatched = false;

        // BM25 over stemmed and raw index entries
        const tfStem = doc.termFreq.get(stem) ?? 0;
        if (tfStem > 0) {
          const idfVal = this.idf(stem);
          const denom =
            tfStem +
            this.k1 *
              (1 - this.b + this.b * (doc.docLength / this.avgDocLength));
          score += idfVal * ((tfStem * (this.k1 + 1)) / denom);
          termMatched = true;
        } else if (raw !== stem) {
          const tfRaw = doc.termFreq.get(raw) ?? 0;
          if (tfRaw > 0) {
            const idfVal = this.idf(raw);
            const denom =
              tfRaw +
              this.k1 *
                (1 - this.b + this.b * (doc.docLength / this.avgDocLength));
            score += idfVal * ((tfRaw * (this.k1 + 1)) / denom);
            termMatched = true;
          }
        }

        // Exact server name match boost
        if (doc.serverLower === raw || doc.serverLower === stem) {
          score += 5.5;
          termMatched = true;
        }

        // Prefix & substring boost on tool name tokens
        if (raw.length >= 2) {
          let namePrefixHit = false;
          for (const nt of doc.nameTokens) {
            if (nt === raw || stemToken(nt) === stem) {
              score += 3.5;
              namePrefixHit = true;
              matchedNameTokenCount += 1;
              termMatched = true;
              break;
            }
            if (nt.startsWith(raw)) {
              score += 2.4;
              namePrefixHit = true;
              matchedNameTokenCount += 0.7;
              termMatched = true;
              break;
            }
          }

          if (!namePrefixHit) {
            if (doc.idLower.includes(raw)) {
              score += 1.8;
              termMatched = true;
            } else if (raw.length >= 3) {
              // Check prefix against all indexed document tokens
              let tokenPrefixFound = false;
              for (const dt of doc.allRawTokens) {
                if (dt.startsWith(raw)) {
                  score += 1.1;
                  tokenPrefixFound = true;
                  termMatched = true;
                  break;
                }
              }
              if (!tokenPrefixFound && doc.descriptionLower.includes(raw)) {
                score += 0.6;
                termMatched = true;
              }
            }
          }
        }

        if (termMatched) {
          matchedTerms.push(raw);
        }
      }

      // Synonyms are lower-weight exact-token alternatives, not extra query
      // terms. Require every token of a multi-word synonym and keep only the
      // best alternative so aliases cannot inflate the lexical score.
      for (const expansion of expansions) {
        if (expansion.source.every((term) => doc.termFreq.has(term))) {
          continue;
        }
        let best = 0;
        for (const alternative of expansion.alternatives) {
          let alternativeScore = 0;
          for (const term of alternative) {
            const tf = doc.termFreq.get(term) ?? 0;
            if (tf === 0) {
              alternativeScore = 0;
              break;
            }
            const denom = tf + this.k1 *
              (1 - this.b + this.b * (doc.docLength / this.avgDocLength));
            alternativeScore += this.idf(term) * ((tf * (this.k1 + 1)) / denom);
            if (doc.nameTokens.some((token) => stemToken(token) === term)) {
              alternativeScore += 3.5;
            }
            if (stemToken(doc.serverLower) === term) {
              alternativeScore += 5.5;
            }
          }
          best = Math.max(best, alternativeScore / alternative.length);
        }
        if (best > 0) {
          score += best * 0.75;
          for (const raw of expansion.rawTerms) {
            if (!matchedTerms.includes(raw)) {
              matchedTerms.push(raw);
            }
          }
        }
      }

      if (matchedNameTokenCount > 0 && doc.nameTokens.length > 0) {
        const namePrecision = Math.min(
          1,
          matchedNameTokenCount / doc.nameTokens.length,
        );
        score += namePrecision * 3.5;
      }

      if (matchedTerms.length > 0 && queryPairs.length > 1) {
        const coverage = matchedTerms.length / queryPairs.length;
        score += coverage * 4.5;
      }

      if (score > 0) {
        hits.push({
          entry: doc.entry,
          score: Math.round(score * 1000) / 1000,
          matchedTerms,
        });
      }
    }

    hits.sort((a, b) => {
      if (b.score !== a.score) {
        return b.score - a.score;
      }
      return a.entry.id.localeCompare(b.entry.id);
    });

    return hits.slice(0, limit);
  }
}
