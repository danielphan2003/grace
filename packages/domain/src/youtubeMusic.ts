// Keep the source literal intact through minification. This runs only in the user's YouTube Music tab.
export const youtubeMusicSnippet = String.raw`(async () => {
  const log = (...args) => console.log("[Grace Export]", ...args);
  if (location.hostname !== "music.youtube.com" || location.protocol !== "https:") {
    return alert("Open https://music.youtube.com and run Grace Export there.");
  }
  const cfg = key => window.ytcfg?.get(key);
  const cookie = name => document.cookie.split(/;\s*/).find(c => c.startsWith(name + "="))?.slice(name.length + 1);
  const sid = cookie("SAPISID") || cookie("__Secure-3PAPISID");
  const context = cfg("INNERTUBE_CONTEXT");
  if (!sid || !context) return alert("Sign in to YouTube Music and reload before exporting.");

  async function browse(body) {
    const time = Math.floor(Date.now() / 1000);
    const input = new TextEncoder().encode([time, sid, location.origin].join(" "));
    const bytes = new Uint8Array(await crypto.subtle.digest("SHA-1", input));
    const hash = Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
    const headers = {
      "Content-Type": "application/json",
      "Authorization": "SAPISIDHASH " + time + "_" + hash,
      "X-Origin": location.origin,
      "X-Goog-AuthUser": String(cfg("SESSION_INDEX") ?? 0),
      "X-Goog-Visitor-Id": cfg("VISITOR_DATA") || context.client?.visitorData || ""
    };
    const page = cfg("DELEGATED_SESSION_ID");
    if (page) headers["X-Goog-PageId"] = page;
    const res = await fetch("/youtubei/v1/browse", {
      method: "POST", credentials: "include", mode: "same-origin", redirect: "error",
      headers, body: JSON.stringify({ context, ...body })
    });
    if (!res.ok) throw Error("YouTube Music returned HTTP " + res.status);
    return res.json();
  }

  function* objects(node) {
    if (!node || typeof node !== "object") return;
    yield node;
    for (const child of Object.values(node)) yield* objects(child);
  }
  const find = (node, key) => {
    for (const obj of objects(node)) if (obj[key]) return obj[key];
  };
  const text = value => value?.runs?.map(r => r.text).join("").trim() || value?.simpleText || "";
  const editable = node => !!(find(node, "musicEditablePlaylistDetailHeaderRenderer") ||
    find(node, "editPlaylistEndpoint") || find(node, "playlistEditorEndpoint") ||
    find(node, "deletePlaylistEndpoint") || find(node, "isEditable") || find(node, "isOwned"));
  const tracks = (rows) => {
    const result = [];
    for (const row of rows) {
      const item = row.musicResponsiveListItemRenderer;
      if (!item) continue;
      const cols = item.flexColumns?.map(c => c.musicResponsiveListItemFlexColumnRenderer?.text) || [];
      const videoId = item.playlistItemData?.videoId || find(cols[0], "watchEndpoint")?.videoId || find(item, "watchEndpoint")?.videoId;
      const title = text(cols[0]) || videoId;
      if (!title) throw Error("Could not read a track. Export stopped to avoid a partial list.");
      const runs = cols[1]?.runs || [];
      const artists = runs.filter(r => r.navigationEndpoint?.browseEndpoint?.browseId?.startsWith("UC")).map(r => r.text);
      if (!artists.length && text(cols[1])) artists.push(text(cols[1]).split(" • ")[0]);
      const album = text(cols[2]);
      const duration = text(item.fixedColumns?.[0]?.musicResponsiveListItemFixedColumnRenderer?.text);
      const durationMs = /^\d+(:\d\d){1,2}$/.test(duration)
        ? duration.split(":").reduce((s, part) => s * 60 + Number(part), 0) * 1000 : undefined;
      result.push({ videoId, title, artists, album: album || undefined, durationMs, orderIndex: result.length });
    }
    return result;
  };

  async function read(browseId, library = false, owned = true) {
    const rows = [];
    const seen = new Set();
    let response = await browse({ browseId });
    if (!owned && !editable(response.header) && !editable(response.contents)) return null;
    for (;;) {
      const root = response.continuationContents || response.contents;
      const shelf = library
        ? find(root, "gridRenderer") || find(root, "gridContinuation")
        : find(root, "musicPlaylistShelfRenderer") || find(root, "musicPlaylistShelfContinuation");
      const list = shelf || find(root, "musicShelfRenderer") || find(root, "musicShelfContinuation");
      const items = list?.contents || list?.items ||
        find(response, "appendContinuationItemsAction")?.continuationItems ||
        find(response, "reloadContinuationItemsCommand")?.continuationItems;
      if (!items) {
        if (!seen.size && (find(root, "messageRenderer") || find(root, "musicNoContentRenderer"))) break;
        throw Error("Unknown YouTube Music layout. Export stopped to avoid a partial list.");
      }
      for (const item of items) if (!item.continuationItemRenderer) rows.push(item);
      const next = list?.continuations?.[0]?.nextContinuationData?.continuation ||
        find(items.find(i => i.continuationItemRenderer), "continuationCommand")?.token;
      if (!next) break;
      if (seen.has(next)) throw Error("YouTube Music repeated a page. Please retry.");
      seen.add(next);
      log(rows.length, "items read, loading more...");
      response = await browse({ continuation: next });
    }
    return rows;
  }

  log("Reading Liked Music...");
  const likedTracks = tracks(await read("VLLM"));
  log(likedTracks.length, "liked tracks. Reading playlists...");
  const playlists = [];
  const visited = new Set();
  for (const row of await read("FEmusic_liked_playlists", true)) {
    const card = row.musicTwoRowItemRenderer || row.musicResponsiveListItemRenderer;
    if (!card) continue;
    const title = card.title || card.flexColumns?.[0]?.musicResponsiveListItemFlexColumnRenderer?.text;
    const id = card.navigationEndpoint?.browseEndpoint?.browseId || find(title, "browseEndpoint")?.browseId;
    if (!id?.startsWith("VL") || /^VL(LM$|EP$|SE$|RD|OLAK|LL$|WL$)/.test(id) || visited.has(id)) continue;
    visited.add(id);
    const rows = await read(id, false, editable(card));
    if (rows === null) continue;
    playlists.push({ externalId: id.slice(2), name: text(title) || id, orderIndex: playlists.length, tracks: tracks(rows) });
    log(playlists.length, "personal playlists read.");
  }
  const exportedAt = new Date().toISOString();
  const data = JSON.stringify({ schemaVersion: 1, source: "ytmusic-snippet", exportedAt, likedTracks, playlists });
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([data], { type: "application/json" }));
  link.download = "grace-ytmusic-export-" + exportedAt.slice(0, 10) + ".json";
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 10000);
  log("Done. Open the downloaded JSON file in Grace.");
})().catch(error => console.error("[Grace Export]", error.message));`;
