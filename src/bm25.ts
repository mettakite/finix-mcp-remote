/**
 * BM25 ranking over the sections in docs-index.json, ported from
 * finix_mcp/search.py. Document statistics (df, avgdl, n_docs) and per-section
 * tokens come precomputed from export_index.py; only queries are tokenized here.
 */

export interface IndexStats {
	n_docs: number;
	avgdl: number;
	df: Record<string, number>;
	k1: number;
	b: number;
	title_weight: number;
	legacy_penalty: number;
}

export interface Section {
	id: string;
	page: string;
	title: string;
	heading: string;
	url: string | null;
	text: string;
	examples: { lang: string | null; code: string }[];
	tokens: string[];
	title_tokens: string[];
	source: string;
	legacy: boolean;
}

export interface DocsIndexFile {
	stats: IndexStats;
	sections: Section[];
}

export interface Hit {
	section: Section;
	score: number;
}

// Same rules as finix_mcp.search.tokenize.
const TOKEN_RE = /[a-z0-9]+(?:[_-][a-z0-9]+)*/g;
const STOPWORDS = new Set([
	"a",
	"an",
	"and",
	"are",
	"as",
	"at",
	"be",
	"by",
	"can",
	"do",
	"does",
	"for",
	"from",
	"how",
	"i",
	"if",
	"in",
	"is",
	"it",
	"my",
	"of",
	"on",
	"or",
	"that",
	"the",
	"this",
	"to",
	"what",
	"when",
	"where",
	"which",
	"with",
	"you",
	"your",
	"we",
	"our",
	"will",
]);

export function tokenize(text: string): string[] {
	const out: string[] = [];
	for (const tok of text.toLowerCase().match(TOKEN_RE) ?? []) {
		if (STOPWORDS.has(tok)) continue;
		out.push(tok);
		// Also emit the pieces of snake_case / kebab-case identifiers so
		// "merchant identity" matches "merchant_identity" and vice versa.
		if (tok.includes("_") || tok.includes("-")) {
			for (const p of tok.split(/[_-]/)) {
				if (p && !STOPWORDS.has(p)) out.push(p);
			}
		}
	}
	return out;
}

export class BM25 {
	private readonly stats: IndexStats;
	private readonly sections: Section[];
	private readonly docLen: number[];
	/** term -> [(section index, weighted term frequency)] */
	private readonly postings = new Map<string, [number, number][]>();

	constructor(index: DocsIndexFile) {
		this.stats = index.stats;
		this.sections = index.sections;
		this.docLen = this.sections.map((s) => s.tokens.length + s.title_tokens.length);

		const { title_weight } = this.stats;
		this.sections.forEach((s, i) => {
			const tf = new Map<string, number>();
			for (const t of s.tokens) tf.set(t, (tf.get(t) ?? 0) + 1);
			for (const t of s.title_tokens) tf.set(t, (tf.get(t) ?? 0) + title_weight);
			for (const [t, f] of tf) {
				let list = this.postings.get(t);
				if (!list) this.postings.set(t, (list = []));
				list.push([i, f]);
			}
		});
	}

	get vocabularySize(): number {
		return Object.keys(this.stats.df).length;
	}

	idf(term: string): number {
		const df = this.stats.df[term] ?? 0;
		return Math.log(1 + (this.stats.n_docs - df + 0.5) / (df + 0.5));
	}

	search(query: string, limit = 5, source?: string | null): Hit[] {
		const qTerms = new Set(tokenize(query));
		if (qTerms.size === 0) return [];

		const { k1, b, avgdl, legacy_penalty } = this.stats;
		const scores = new Map<number, number>();
		for (const term of qTerms) {
			const idf = this.idf(term);
			for (const [i, tf] of this.postings.get(term) ?? []) {
				const denom = tf + k1 * (1 - b + (b * this.docLen[i]) / avgdl);
				scores.set(i, (scores.get(i) ?? 0) + (idf * (tf * (k1 + 1))) / denom);
			}
		}

		const hits: Hit[] = [];
		for (const [i, raw] of scores) {
			const section = this.sections[i];
			if (source && section.source !== source) continue;
			const score = section.legacy ? raw * legacy_penalty : raw;
			hits.push({ section, score });
		}
		hits.sort((x, y) => y.score - x.score);

		// One section per page in the top results keeps the list diverse; a second
		// section from the same page only appears once every other page has had its turn.
		const seenPages = new Set<string>();
		const primary: Hit[] = [];
		const overflow: Hit[] = [];
		for (const h of hits) {
			(seenPages.has(h.section.page) ? overflow : primary).push(h);
			seenPages.add(h.section.page);
		}
		return [...primary, ...overflow].slice(0, limit);
	}
}

/** Return the window of `text` densest in query terms, trimmed to `width` chars. */
export function excerpt(text: string, query: string, width = 420): string {
	const terms = new Set(tokenize(query));
	if (text.length <= width) return text;
	let bestStart = 0;
	let bestScore = -1;
	const step = Math.max(40, Math.floor(width / 4));
	const end = Math.max(1, text.length - width);
	for (let start = 0; start < end; start += step) {
		const window = text.slice(start, start + width).toLowerCase();
		let score = 0;
		for (const t of terms) score += window.split(t).length - 1;
		if (score > bestScore) {
			bestStart = start;
			bestScore = score;
		}
	}
	const snippet = text.slice(bestStart, bestStart + width).trim();
	const prefix = bestStart > 0 ? "…" : "";
	const suffix = bestStart + width < text.length ? "…" : "";
	return `${prefix}${snippet}${suffix}`;
}
