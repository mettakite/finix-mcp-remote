import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";
import { BM25, excerpt, type DocsIndexFile, type Hit, type Section } from "./bm25";
import index from "./docs-index.json";

const API_REFERENCE = "https://finix.com/docs/api/overview/";
const SOURCES = ["guides", "api-examples", "openapi"] as const;

interface Page {
	path: string;
	title: string;
	url: string | null;
	source: string;
	legacy: boolean;
	sections: Section[];
}

// Built once per isolate; createServer runs per request and reuses these.
const docs = index as unknown as DocsIndexFile;
const bm25 = new BM25(docs);
const pages = groupPages(docs.sections);

function groupPages(sections: Section[]): Page[] {
	const byPath = new Map<string, Page>();
	for (const s of sections) {
		let page = byPath.get(s.page);
		if (!page) {
			page = {
				path: s.page,
				title: s.title,
				url: s.url ? s.url.split("#")[0] : null,
				source: s.source,
				legacy: s.legacy,
				sections: [],
			};
			byPath.set(s.page, page);
		}
		page.sections.push(s);
	}
	return [...byPath.values()];
}

/**
 * The export stores sections, not whole pages, so the page body is rebuilt from
 * them in order. Long sections that were split share a heading; the heading is
 * written once, before the first part (ids of later parts end in ~N).
 */
function pageText(page: Page): string {
	return page.sections
		.map((s) => {
			const continuation = /~\d+$/.test(s.id);
			return s.heading === page.title || continuation
				? s.text
				: `## ${s.heading}\n\n${s.text}`;
		})
		.join("\n\n");
}

function stripSlashes(s: string): string {
	return s.replace(/^\/+|\/+$/g, "");
}

function pageByPath(path: string): Page | undefined {
	const norm = path.trim().replace(/^\/+/, "");
	const exact = pages.find((p) => p.path === norm);
	if (exact) return exact;
	// Allow lookups by URL (with or without an #anchor) or by path without extension.
	const target = norm.split("#")[0].replace(/\/+$/, "");
	const noExt = (s: string) => s.replace(/\.[^./]*$/, "");
	for (const p of pages) {
		if (p.url) {
			const url = p.url.replace(/\/+$/, "");
			const rel = stripSlashes(new URL(p.url).pathname);
			if (target === url || stripSlashes(target) === rel) return p;
		}
		if (noExt(p.path) === noExt(norm)) return p;
	}
	return undefined;
}

function formatHit(rank: number, hit: Hit, query: string): string {
	const s = hit.section;
	const where = s.title + (s.heading && s.heading !== s.title ? ` › ${s.heading}` : "");
	const flags: string[] = [];
	if (s.legacy) flags.push(`legacy API example — the live reference is ${API_REFERENCE}`);
	if (s.source === "openapi") flags.push("from OpenAPI spec");
	const flagTxt = flags.length ? ` _(${flags.join("; ")})_` : "";
	const urlLine = s.url ? `URL: ${s.url}` : "URL: (unpublished page)";
	return (
		`### ${rank}. ${where}${flagTxt}\n` +
		`${urlLine}\n` +
		`Path: \`${s.page}\`  ·  score ${hit.score.toFixed(2)}\n\n` +
		`${excerpt(s.text, query)}\n`
	);
}

function text(t: string) {
	return { content: [{ type: "text" as const, text: t }] };
}

function createServer() {
	const server = new McpServer(
		{
			name: "finix-docs",
			version: "0.2.0",
		},
		{
			instructions:
				"Answers questions about integrating with Finix (payments, onboarding, payouts, " +
				"disputes, settlements, webhooks) from the Finix documentation repo. Always call " +
				"search_docs first, then read_page for the top hit if more context is needed. " +
				"Cite every claim with the URL returned in the results.",
		},
	);

	server.registerTool(
		"search_docs",
		{
			description:
				"Search the Finix documentation and return the best-matching sections with URLs to cite.",
			inputSchema: z.object({
				query: z
					.string()
					.describe(
						'A developer question or keywords, e.g. "how do I create a merchant identity" or "webhook signature verification".',
					),
				limit: z
					.number()
					.int()
					.default(5)
					.describe("Maximum number of sections to return (1–15)."),
				source: z
					.string()
					.optional()
					.describe(
						'Optional filter: "guides" (published guides), "api-examples" (request and response examples per endpoint), or "openapi" (only when a spec is loaded).',
					),
			}),
		},
		async ({ query, limit, source }) => {
			const n = Math.max(1, Math.min(limit, 15));
			if (source != null && !(SOURCES as readonly string[]).includes(source)) {
				return text('source must be one of: "guides", "api-examples", "openapi"');
			}
			const hits = bm25.search(query, n, source);
			if (!hits.length) {
				return text(
					`No matches for ${JSON.stringify(query)}. Try fewer or different keywords, or call list_pages to browse.`,
				);
			}
			const out = [`## Results for: ${query}\n`];
			hits.forEach((h, i) => out.push(formatHit(i + 1, h, query)));
			out.push(
				"Cite the URL of each section you rely on. Call read_page(path) for the full page.",
			);
			return text(out.join("\n"));
		},
	);

	server.registerTool(
		"read_page",
		{
			description: "Return the full cleaned Markdown of one documentation page.",
			inputSchema: z.object({
				path: z
					.string()
					.describe(
						'The repo-relative path from a search result (e.g. "guides/payments/modify.mdx"), or the page URL.',
					),
			}),
		},
		async ({ path }) => {
			const page = pageByPath(path);
			if (!page) {
				return text(
					`No page found for ${JSON.stringify(path)}. Use the Path value from search_docs.`,
				);
			}
			const header = [
				`# ${page.title}`,
				`URL: ${page.url ?? "(unpublished)"}`,
				`Path: \`${page.path}\``,
			];
			if (page.legacy)
				header.push(`Note: legacy API example; the live reference is ${API_REFERENCE}`);
			return text(header.join("\n") + "\n\n---\n\n" + pageText(page));
		},
	);

	server.registerTool(
		"list_pages",
		{
			description:
				"List indexed pages as a table (title, path, URL), optionally filtered by section.",
			inputSchema: z.object({
				section: z
					.string()
					.optional()
					.describe(
						'A path prefix such as "guides/onboarding", "guides/payments", or "apis/transfers". Omit to list every page.',
					),
			}),
		},
		async ({ section }) => {
			const prefix = (section ?? "").trim().replace(/^\/+/, "");
			const rows = prefix ? pages.filter((p) => p.path.startsWith(prefix)) : pages;
			if (!rows.length) return text(`No pages under ${JSON.stringify(prefix)}.`);
			const lines = [
				`${rows.length} page(s)` + (prefix ? ` under \`${prefix}\`` : ""),
				"",
				"| Title | Path | URL |",
				"|---|---|---|",
			];
			for (const p of rows) lines.push(`| ${p.title} | \`${p.path}\` | ${p.url ?? ""} |`);
			return text(lines.join("\n"));
		},
	);

	server.registerTool(
		"index_stats",
		{
			description:
				"Report what is indexed: docs root, page and section counts per source, and whether an OpenAPI spec is loaded.",
			inputSchema: z.object({}),
		},
		async () => {
			const bySource = new Map<string, number>();
			for (const p of pages) bySource.set(p.source, (bySource.get(p.source) ?? 0) + 1);
			const lines = [
				"Docs root: bundled docs-index.json (exported from the Finix docs repo)",
				`Pages: ${pages.length}`,
				`Sections (chunks): ${docs.sections.length}`,
				`Vocabulary: ${bm25.vocabularySize} terms`,
				"",
				"| Source | Pages |",
				"|---|---|",
			];
			for (const [k, v] of [...bySource].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
				lines.push(`| ${k} | ${v} |`);
			}
			if (!bySource.has("openapi")) {
				lines.push(
					"\nNo OpenAPI spec loaded. Re-export the index with FINIX_OPENAPI_PATH set to a YAML/JSON file to index operations.",
				);
			}
			return text(lines.join("\n"));
		},
	);

	server.registerPrompt(
		"answer_developer_question",
		{
			description: "Answer a Finix integration question with inline citations to the docs.",
			argsSchema: z.object({ question: z.string() }),
		},
		({ question }) => ({
			messages: [
				{
					role: "user" as const,
					content: {
						type: "text" as const,
						text:
							`Answer this Finix integration question: ${question}\n\n` +
							"1. Call search_docs with the question (and once more with 2–3 key terms if the first pass is thin).\n" +
							"2. Call read_page on the one or two most relevant paths.\n" +
							"3. Answer in plain language with a code sample when one exists in the docs.\n" +
							"4. After each claim, cite the section URL in parentheses. If the docs do not cover it, say so " +
							`instead of guessing, and point to ${API_REFERENCE} for the live API reference.`,
					},
				},
			],
		}),
	);

	return server;
}

const handler = createMcpHandler(createServer);

function landingPage(origin: string): string {
	return [
		"finix-docs is a remote Model Context Protocol (MCP) server that answers developer " +
			"questions about integrating with Finix (payments, onboarding, payouts, disputes, " +
			"settlements, webhooks) by searching the Finix documentation and returning the " +
			"matching sections with links to the public docs pages, so every answer can cite its source.",
		"",
		"Tools:",
		"  search_docs(query, limit=5, source)  ranked doc sections with a URL to cite",
		"  read_page(path)                      full Markdown of one page, by path or URL",
		"  list_pages(section)                  indexed pages, optionally under a path prefix",
		"  index_stats()                        page, section, and vocabulary counts",
		"",
		`MCP endpoint (Streamable HTTP): ${origin}/mcp`,
		"",
	].join("\n");
}

export default {
	fetch(request: Request, env: Env, ctx: ExecutionContext) {
		const url = new URL(request.url);
		if (request.method === "GET" && url.pathname === "/") {
			return new Response(landingPage(url.origin), {
				headers: { "content-type": "text/plain; charset=utf-8" },
			});
		}
		return handler(request, env, ctx);
	},
} satisfies ExportedHandler<Env>;
