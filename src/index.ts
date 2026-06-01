import { XMLBuilder } from "fast-xml-parser";
import { Hono } from "hono";
import * as v from "valibot";

const app = new Hono();
const xmlBuilder = new XMLBuilder({});

function esitmateQuery(q: string): {
	platform: "niconico" | "youTube" | "bilibili" | "soundCloud";
	id: string;
} | null {
	const url = URL.parse(q);
	if (!url) {
		if (q.match(/^(nm|sm)\d+$/)) {
			// Nicovideo
			return { platform: "niconico", id: q };
		} else if (q.match(/^[\w-]{11}$/)) {
			// Youtube
			return { platform: "youTube", id: q };
		} else if (q.match(/^BV[a-zA-Z0-9]{10}$/)) {
			// Bilibili
			return { platform: "bilibili", id: q };
		}
		return null;
	}

	switch (url.hostname) {
		case "www.nicovideo.jp":
		case "nicovideo.jp":
			return {
				platform: "niconico",
				id: url.pathname.split("/watch/")[1] || "",
			};
		case "www.youtube.com":
		case "youtube.com":
			if (url.pathname === "/watch") {
				const v = url.searchParams.get("v");
				if (v)
					return {
						platform: "youTube",
						id: v,
					};
			}
			return null;
		case "youtu.be":
			return {
				platform: "youTube",
				id: url.pathname.slice(1),
			};
		case "www.bilibili.com":
		case "bilibili.com":
			if (url.pathname.startsWith("/video/")) {
				return {
					platform: "bilibili",
					id: url.pathname.split("/video/")[1] || "",
				};
			}
			return null;
		case "soundcloud.com":
			if (url.pathname.split("/").length == 3) {
				return {
					platform: "soundCloud",
					id: url.pathname.slice(1),
				};
			}
			return null;
		default:
			return null;
	}
}

async function fallbackNicovideo(sourceId: string): Promise<{
	title: string;
	thumbnail: string;
} | null> {
	const url = new URL(
		"https://snapshot.search.nicovideo.jp/api/v2/snapshot/video/contents/search",
	);
	url.searchParams.set("q", "");
	url.searchParams.set("targets", "title");
	url.searchParams.set("fields", "contentId,title,thumbnailUrl");
	url.searchParams.set("filters[contentId][0]", sourceId);
	url.searchParams.set("_sort", "-viewCounter");
	url.searchParams.set("_limit", "1");
	const result = await fetch(url.toString())
		.then((res) => res.json())
		.then((data) =>
			v.safeParse(
				v.object({
					meta: v.object({
						status: v.literal(200),
						totalCount: v.literal(1),
					}),
					data: v.array(
						v.object({
							contentId: v.literal(sourceId),
							title: v.string(),
							thumbnailUrl: v.string(),
						}),
					),
				}),
				data,
			),
		);
	if (!result.success) return null;
	else
		return {
			title: result.output.data[0].title,
			thumbnail: result.output.data[0].thumbnailUrl,
		};
}

async function searchOtoDBSource({
	platform,
	id,
}: Exclude<ReturnType<typeof esitmateQuery>, null>) {
	const urlExternalQuery = new URL("https://otodb.net/api/work/query_external");
	urlExternalQuery.searchParams.set("platform", platform);
	urlExternalQuery.searchParams.set("id", id);

	const res = await fetch(urlExternalQuery.toString())
		.then((res) => res.json())
		.then((data) => v.safeParse(v.object({ work_id: v.number() }), data))
		.catch(() => null);

	if (!res || !res.success) return null;
	return res.output.work_id;
}

async function fetchOtodbData(otodbId: number) {
	const urlWork = new URL("https://otodb.net/api/work/work");
	urlWork.searchParams.set("work_id", otodbId.toString());

	const resWork = await fetch(urlWork.toString())
		.then((res) => res.json())
		.then((data) =>
			v.safeParse(
				v.object({
					id: v.string(),
					thumbnail: v.string(),
					title: v.string(),
				}),
				data,
			),
		);

	if (!resWork.success) return null;
	return resWork.output;
}

function buildUrl(q: Exclude<ReturnType<typeof esitmateQuery>, null>) {
	switch (q.platform) {
		case "niconico":
			return new URL(`watch/${q.id}`, `https://www.nicovideo.jp`).toString();
		case "youTube": {
			const url = new URL("https://www.youtube.com/watch");
			url.searchParams.set("v", q.id);
			return url.toString();
		}
		case "bilibili":
			return new URL(`video/${q.id}`, `https://www.bilibili.com`).toString();
		case "soundCloud":
			return new URL(q.id, `https://soundcloud.com`).toString();
	}
}

type ResolvedData = {
	query: Exclude<ReturnType<typeof esitmateQuery>, null>;
	url: string;
	title: string;
	thumbnail: string;
	otodb?: { id: string };
	identifier: string;
};

type ResolveResult =
	| { ok: true; data: ResolvedData }
	| { ok: false; status: 400 | 404 | 500; message: string };

async function resolveQuery(
	rawQuery: string | undefined,
): Promise<ResolveResult> {
	if (!rawQuery) return { ok: false, status: 400, message: "No query" };

	const parsedQuery = esitmateQuery(rawQuery);
	if (!parsedQuery) return { ok: false, status: 400, message: "Invalid query" };

	const otodbId = await searchOtoDBSource(parsedQuery);
	if (!otodbId) {
		switch (parsedQuery.platform) {
			case "niconico": {
				const fallback = await fallbackNicovideo(parsedQuery.id);
				if (!fallback)
					return { ok: false, status: 404, message: "Cannot fallback" };

				return {
					ok: true,
					data: {
						query: parsedQuery,
						url: buildUrl(parsedQuery),
						title: fallback.title,
						thumbnail: fallback.thumbnail,
						identifier: `niconico:${parsedQuery.id}`,
					},
				};
			}
			default:
				return { ok: false, status: 404, message: "Cannot fallback" };
		}
	}

	const data = await fetchOtodbData(otodbId);
	if (!data)
		return { ok: false, status: 500, message: "Cannot fetch otoDB data" };

	return {
		ok: true,
		data: {
			query: parsedQuery,
			url: buildUrl(parsedQuery),
			title: data.title,
			thumbnail: data.thumbnail,
			otodb: {
				id: data.id,
			},
			identifier: `otodb:${data.id}`,
		},
	};
}

app.get("/", (c) => c.redirect("https://github.com/otoDB/roxy"));

app.get("/xml", async (c) => {
	const result = await resolveQuery(c.req.query("q"));
	if (!result.ok) return c.text(result.message, result.status);

	return c.text(xmlBuilder.build({ data: result.data }), 200, {
		"Content-Type": "application/xml",
	});
});

app.get("/json", async (c) => {
	const result = await resolveQuery(c.req.query("q"));
	if (!result.ok)
		return c.json({ status: "bad", reason: result.message }, result.status);

	return c.json({ status: "ok", payload: result.data });
});

export default app;
