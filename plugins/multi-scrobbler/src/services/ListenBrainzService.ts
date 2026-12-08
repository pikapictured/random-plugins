import { Track } from "../../../defs";
import { currentSettings } from "..";
import Constants from "../constants";
import { BaseService } from "./BaseService";

interface MbidMapping {
    recording_mbid?: string;
    release_mbid?: string;
    release_group_mbid?: string;
    // Cover Art Archive image that ListenBrainz picked, and the release it belongs to
    caa_id?: number;
    caa_release_mbid?: string;
}

interface ListenBrainzListen {
  listened_at: number;
  track_metadata: {
    artist_name: string;
    track_name: string;
    release_name?: string;
    additional_info?: {
      duration_ms?: number;
      artist_mbids?: string[];
      release_mbid?: string;
      release_group_mbid?: string;
      recording_mbid?: string;
      spotify_id?: string;
      youtube_id?: string;
      isrc?: string;
      tags?: string[];
      media_player?: string;
      submission_client?: string;
      music_service?: string;
      origin_url?: string;
    };
    // Added by ListenBrainz when it manages to match the listen to MusicBrainz
    mbid_mapping?: MbidMapping;
  };
  playing_now?: boolean;
}

type TrackMetadata = ListenBrainzListen["track_metadata"];
type ProbeState = "ok" | "missing" | "unknown";

// ---------------------------------------------------------------------------
// Album art settings
// ---------------------------------------------------------------------------

const CAA_BASE = "https://coverartarchive.org";
// Thumbnail sizes to try, best first. 500px is plenty for Discord.
const COVER_SIZES = [500, 250];
// Never probe more than this many image URLs for one track
const MAX_CANDIDATES = 8;
const REQUEST_TIMEOUT_MS = 5000;
const LOOKUP_TIMEOUT_MS = 12000;
const HIT_TTL_MS = 6 * 60 * 60 * 1000;
const MISS_TTL_MS = 2 * 60 * 1000;
const MAX_CACHE_ENTRIES = 50;
// Last resort for tracks MusicBrainz can't identify (brand new releases etc).
// Set to false to only use ListenBrainz / Cover Art Archive.
const USE_ITUNES_FALLBACK = true;
const USER_AGENT =
    "MultiScrobbler-Vendetta/1.0 (+https://github.com/kmmiio99o/vd-plugins)";

const enc = encodeURIComponent;

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(
            () => reject(new Error(`Timed out after ${ms}ms`)),
            ms,
        );
        promise.then(
            (value) => {
                clearTimeout(timer);
                resolve(value);
            },
            (error) => {
                clearTimeout(timer);
                reject(error);
            },
        );
    });
}

function unique(items: (string | undefined)[]): string[] {
    return Array.from(
        new Set(items.filter((item): item is string => Boolean(item))),
    );
}

/** Drops "(feat. X)", "[Deluxe]", spaces and punctuation so titles from different services compare equal */
function normalizeTitle(value?: string): string {
    return (value || "")
        .toLowerCase()
        .replace(/\(.*?\)|\[.*?\]/g, "")
        .replace(/[\s!-/:-@[-`{-~]+/g, "");
}

/** The exact image ListenBrainz picked (what listenbrainz.org shows) */
function caaImageUrls(releaseMbid: string, caaId: number | string): string[] {
    return COVER_SIZES.map(
        (size) => `${CAA_BASE}/release/${releaseMbid}/${caaId}-${size}.jpg`,
    );
}

/** The community-chosen front cover of a release or release group */
function caaFrontUrls(
    type: "release" | "release-group",
    mbid: string,
): string[] {
    return COVER_SIZES.map((size) => `${CAA_BASE}/${type}/${mbid}/front-${size}`);
}

export class ListenBrainzService extends BaseService {
    private coverCache = new Map<
        string,
        { url: string | null; expires: number }
    >();
    private coverLookups = new Map<string, Promise<string | null>>();

    getServiceName(): string {
        return "ListenBrainz";
    }

    protected logVerbose(...args: any[]): void {
        if (currentSettings.verboseLogging) {
            console.log(`[${this.getServiceName()}] Verbose:`, ...args);
        }
    }

    async validateCredentials(): Promise<boolean> {
        try {
            const username = currentSettings.listenbrainzUsername;
            const token = currentSettings.listenbrainzToken;

            if (!username) {
                throw new Error("Username not set for ListenBrainz");
            }

            // For ListenBrainz, we don't need a token to read public data
            // But we can test the connection by fetching user listens
            const url = `${Constants.SERVICES.listenbrainz.baseUrl}/user/${encodeURIComponent(username)}/listens?count=1`;

            const headers: Record<string, string> = {};
            if (token) {
                headers["Authorization"] = `Token ${token}`;
            }

            await this.makeRequest(url, { headers });

            this.log("Credentials validation successful");
            return true;
        } catch (error) {
            this.logError("Credentials validation failed:", error);
            return false;
        }
    }

    async fetchLatestScrobble(): Promise<Track> {
        try {
            const username = currentSettings.listenbrainzUsername;
            const token = currentSettings.listenbrainzToken;

            if (!username) {
                throw new Error("Username not set for ListenBrainz");
            }

            this.logVerbose("Fetching latest scrobble for user:", username);

            // First check for currently playing track
            let currentlyPlaying: ListenBrainzListen | null = null;

            // Helper to normalize ListenBrainz responses which may return either
            // { listens: [...] } or { payload: { listens: [...] } }
            const extractListens = (resp: any): ListenBrainzListen[] | undefined => {
                if (!resp) return undefined;
                if (Array.isArray(resp.listens)) return resp.listens;
                if (resp.payload && Array.isArray(resp.payload.listens))
                    return resp.payload.listens;
                if (resp.data && Array.isArray(resp.data.listens))
                    return resp.data.listens;
                return undefined;
            };

            try {
                const playingNowUrl = `${Constants.SERVICES.listenbrainz.baseUrl}/user/${encodeURIComponent(username)}/playing-now`;
                const headers: Record<string, string> = {};
                if (token) {
                    headers["Authorization"] = `Token ${token}`;
                }

                // Use a permissive any type for response, then normalize with extractListens
                const playingNowRaw: any = await this.makeRequest(playingNowUrl, {
                    headers,
                });
                const playingNowListens = extractListens(playingNowRaw);
                if (playingNowListens && playingNowListens.length > 0) {
                    currentlyPlaying = playingNowListens[0];
                    currentlyPlaying.playing_now = true;
                }
            } catch (error) {
                this.logVerbose(
                    "No currently playing track or failed to fetch:",
                    error,
                );
            }

            let latestListen: ListenBrainzListen;

            if (currentlyPlaying) {
                latestListen = currentlyPlaying;
                this.logVerbose("Using currently playing track");
            } else {
                // Fetch recent listens
                const url = `${Constants.SERVICES.listenbrainz.baseUrl}/user/${encodeURIComponent(username)}/listens?count=1`;
                const headers: Record<string, string> = {};
                if (token) {
                    headers["Authorization"] = `Token ${token}`;
                }

                // Fetch recent listens and normalize different response shapes
                const dataRaw: any = await this.makeRequest(url, {
                    headers,
                });

                const recentListens = ((): ListenBrainzListen[] | undefined => {
                    if (!dataRaw) return undefined;
                    if (Array.isArray(dataRaw.listens)) return dataRaw.listens;
                    if (dataRaw.payload && Array.isArray(dataRaw.payload.listens))
                        return dataRaw.payload.listens;
                    if (dataRaw.data && Array.isArray(dataRaw.data.listens))
                        return dataRaw.data.listens;
                    return undefined;
                })();

                if (!recentListens || recentListens.length === 0) {
                    throw new Error("No listens found");
                }

                latestListen = recentListens[0];
                this.logVerbose("Using latest completed listen");
            }

            this.logVerbose("Raw listen data:", latestListen);

            const isNowPlaying = Boolean(latestListen.playing_now);
            const trackTimestamp =
        latestListen.listened_at || Math.floor(Date.now() / 1000);

            let duration: number | null = null;
            let endTime: number | null = null;

            // Extract duration from additional_info if available
            if (latestListen.track_metadata.additional_info?.duration_ms) {
                duration = Math.floor(
                    latestListen.track_metadata.additional_info.duration_ms / 1000,
                );
                if (isNowPlaying && duration > 0) {
                    endTime = trackTimestamp + duration;
                }
            }

            // Only worth looking for art while the track is actually showing
            const albumArt = isNowPlaying
                ? await this.resolveAlbumArt(latestListen.track_metadata)
                : null;

            const track: Track = {
                name: latestListen.track_metadata.track_name,
                artist: latestListen.track_metadata.artist_name,
                album: latestListen.track_metadata.release_name || "",
                albumArt,
                url:
          latestListen.track_metadata.additional_info?.origin_url ||
          `https://listenbrainz.org/player/${latestListen.track_metadata.additional_info?.recording_mbid || `${encodeURIComponent(latestListen.track_metadata.artist_name)}/${encodeURIComponent(latestListen.track_metadata.track_name)}`}`,

                date: isNowPlaying
                    ? "now"
                    : new Date(trackTimestamp * 1000).toISOString(),
                nowPlaying: isNowPlaying,
                loved: false,
                from: trackTimestamp,
                to: endTime,
                duration,
            };

            this.logVerbose("Processed track:", track);
            this.log(
                `${isNowPlaying ? "Now playing" : "Last played"}:`,
                `${track.artist} - ${track.name}`,
            );

            return track;
        } catch (error) {
            this.logError("Failed to fetch latest listen:", error);
            throw error;
        }
    }

    protected getErrorMessage(error: any): string {
    // ListenBrainz uses different error format
        if (error.error) {
            return error.error;
        }
        if (error.message) {
            return error.message;
        }
        return error.toString() || "Unknown error";
    }

    // -----------------------------------------------------------------------
    // Album art
    //
    // Order of attempts (the first image that really exists wins):
    //   1. The cover ListenBrainz matched itself (mbid_mapping.caa_id), then
    //      any release / release group MBIDs on the listen
    //   2. Asking ListenBrainz to identify the recording (for listens that
    //      arrive without MBIDs, e.g. "playing now" from Spotify)
    //   3. iTunes search (optional, see USE_ITUNES_FALLBACK)
    //
    // Results are cached per track so the 5s polling never repeats lookups.
    // -----------------------------------------------------------------------

    private async resolveAlbumArt(meta: TrackMetadata): Promise<string | null> {
        const key = [
            meta.artist_name,
            meta.track_name,
            meta.release_name,
            meta.mbid_mapping?.recording_mbid,
            meta.additional_info?.recording_mbid,
            meta.additional_info?.release_mbid,
        ]
            .join("|")
            .toLowerCase();

        const cached = this.coverCache.get(key);
        if (cached && cached.expires > Date.now()) {
            return cached.url;
        }

        // Share one lookup if a new poll starts while the previous one is running
        let lookup = this.coverLookups.get(key);
        if (!lookup) {
            lookup = this.runCoverLookup(key, meta);
            this.coverLookups.set(key, lookup);
        }
        return lookup;
    }

    private async runCoverLookup(
        key: string,
        meta: TrackMetadata,
    ): Promise<string | null> {
        let url: string | null = null;
        try {
            url = await withTimeout(this.findAlbumArt(meta), LOOKUP_TIMEOUT_MS);
        } catch (error) {
            this.logError("Album art lookup failed:", error);
        } finally {
            this.coverLookups.delete(key);
        }

        if (this.coverCache.size >= MAX_CACHE_ENTRIES) {
            const oldest = this.coverCache.keys().next().value;
            if (oldest !== undefined) this.coverCache.delete(oldest);
        }
        this.coverCache.set(key, {
            url,
            expires: Date.now() + (url ? HIT_TTL_MS : MISS_TTL_MS),
        });

        if (!url) {
            this.log(`No album art found for ${meta.artist_name} - ${meta.track_name}`);
        }
        return url;
    }

    private async findAlbumArt(meta: TrackMetadata): Promise<string | null> {
        // 1. What ListenBrainz matched, plus any MBIDs the scrobbler sent
        const direct = await this.probeAll(this.coverCandidates(meta));
        if (direct.verified) {
            return this.foundArt("Cover Art Archive", direct.verified);
        }

        // 2. Ask ListenBrainz what this recording is
        const looked = await this.probeAll(await this.lookupCandidates(meta));
        if (looked.verified) {
            return this.foundArt("ListenBrainz lookup", looked.verified);
        }

        // 3. iTunes
        if (USE_ITUNES_FALLBACK) {
            const itunes = await this.searchItunes(meta);
            if (itunes) {
                return this.foundArt("iTunes", itunes);
            }
        }

        // Nothing could be confirmed. If that's only because a request failed
        // (not because the image is missing), let Discord try our best guess.
        const guess = direct.unverified || looked.unverified;
        if (guess) {
            return this.foundArt("Cover Art Archive (unverified)", guess);
        }
        return null;
    }

    private foundArt(source: string, url: string): string {
        this.log(`Album art found via ${source}:`, url);
        return url;
    }

    /** Image URLs worth trying for a listen, best first */
    private coverCandidates(meta: TrackMetadata): string[] {
        const mapping = meta.mbid_mapping;
        const info = meta.additional_info;
        const urls: string[] = [];

        if (mapping?.caa_id && mapping.caa_release_mbid) {
            urls.push(...caaImageUrls(mapping.caa_release_mbid, mapping.caa_id));
        }

        const releases = unique([
            mapping?.caa_release_mbid,
            mapping?.release_mbid,
            info?.release_mbid,
        ]);
        for (const mbid of releases) {
            urls.push(...caaFrontUrls("release", mbid));
        }

        const groups = unique([mapping?.release_group_mbid, info?.release_group_mbid]);
        for (const mbid of groups) {
            urls.push(...caaFrontUrls("release-group", mbid));
        }

        return unique(urls);
    }

    /** Uses ListenBrainz's metadata API to find cover art for listens that came without any */
    private async lookupCandidates(meta: TrackMetadata): Promise<string[]> {
        const base = Constants.SERVICES.listenbrainz.baseUrl;
        let recordingMbid =
            meta.mbid_mapping?.recording_mbid ||
            meta.additional_info?.recording_mbid;
        let matchedRelease: string | undefined;

        if (!recordingMbid) {
            // /metadata/lookup needs a user token
            const token = currentSettings.listenbrainzToken;
            if (!token) {
                this.logVerbose("Skipping MBID lookup: no ListenBrainz token set");
                return [];
            }

            const query = [
                `artist_name=${enc(meta.artist_name)}`,
                `recording_name=${enc(meta.track_name)}`,
            ];
            if (meta.release_name) {
                query.push(`release_name=${enc(meta.release_name)}`);
            }

            const match = await this.getJson(
                `${base}/metadata/lookup/?${query.join("&")}`,
                { Authorization: `Token ${token}` },
            );
            recordingMbid = match?.recording_mbid || undefined;
            matchedRelease = match?.release_mbid || undefined;
        }

        const urls: string[] = [];
        let release: any;

        if (recordingMbid) {
            const data = await this.getJson(
                `${base}/metadata/recording/?recording_mbids=${enc(recordingMbid)}&inc=release`,
            );
            release = data?.[recordingMbid]?.release;
        }

        if (release?.caa_id && release?.caa_release_mbid) {
            urls.push(...caaImageUrls(release.caa_release_mbid, release.caa_id));
        }
        for (const mbid of unique([release?.mbid, matchedRelease])) {
            urls.push(...caaFrontUrls("release", mbid));
        }

        return unique(urls);
    }

    /** iTunes search, accepting only results whose title and artist (or album) match */
    private async searchItunes(meta: TrackMetadata): Promise<string | null> {
        const data = await this.getJson(
            `https://itunes.apple.com/search?media=music&entity=song&limit=10&term=${enc(`${meta.artist_name} ${meta.track_name}`)}`,
        );
        const results: any[] = Array.isArray(data?.results) ? data.results : [];

        const wantTrack = normalizeTitle(meta.track_name);
        const wantArtist = normalizeTitle(meta.artist_name);
        const wantAlbum = normalizeTitle(meta.release_name);
        if (!wantTrack || !wantArtist) return null;

        let best: any = null;
        let bestScore = 0;
        for (const result of results) {
            if (!result?.artworkUrl100) continue;
            if (normalizeTitle(result.trackName) !== wantTrack) continue;

            let score = 1;
            const artist = normalizeTitle(result.artistName);
            if (artist && (artist.includes(wantArtist) || wantArtist.includes(artist))) {
                score += 2;
            }
            if (wantAlbum && normalizeTitle(result.collectionName) === wantAlbum) {
                score += 2;
            }
            if (score > bestScore) {
                best = result;
                bestScore = score;
            }
        }

        // Title match alone isn't enough, it must also match the artist or album
        if (!best || bestScore < 3) return null;
        return (best.artworkUrl100 as string).replace(
            /\/\d+x\d+bb\.(jpg|png)$/,
            "/600x600bb.jpg",
        );
    }

    /**
     * Returns the first URL that really serves an image (`verified`, resolved
     * to its final address after redirects) and the first one we couldn't
     * check because the request failed (`unverified`).
     */
    private async probeAll(
        candidates: string[],
    ): Promise<{ verified?: string; unverified?: string }> {
        let unverified: string | undefined;

        for (const candidate of candidates.slice(0, MAX_CANDIDATES)) {
            const probe = await this.probeImage(candidate);
            if (probe.state === "ok") {
                return { verified: probe.url };
            }
            if (probe.state === "unknown" && !unverified) {
                unverified = candidate;
            }
        }

        return { unverified };
    }

    private async probeImage(
        url: string,
    ): Promise<{ state: ProbeState; url: string }> {
        try {
            // HEAD follows Cover Art Archive's redirect to archive.org. A cover
            // that doesn't exist (or has no thumbnail yet) ends in a 404.
            const response = await withTimeout(
                fetch(url, { method: "HEAD" }),
                REQUEST_TIMEOUT_MS,
            );

            if (response.ok) {
                const type = response.headers.get("content-type") || "";
                if (type && !type.startsWith("image/")) {
                    this.logVerbose("Not an image:", url, type);
                    return { state: "missing", url };
                }
                // Hand Discord the final direct image URL instead of the redirecting one
                const finalUrl = /^https?:\/\//.test(response.url || "")
                    ? response.url
                    : url;
                this.logVerbose("Cover found:", url, "->", finalUrl);
                return { state: "ok", url: finalUrl };
            }

            if (response.status === 404 || response.status === 410) {
                this.logVerbose("No cover at:", url);
                return { state: "missing", url };
            }

            this.logVerbose(`Couldn't check cover (HTTP ${response.status}):`, url);
            return { state: "unknown", url };
        } catch (error) {
            this.logVerbose("Couldn't check cover:", url, error);
            return { state: "unknown", url };
        }
    }

    /** Plain fetch for lookups: no retries, so a bad lookup can't stall the presence update */
    private async getJson(
        url: string,
        headers: Record<string, string> = {},
    ): Promise<any | null> {
        try {
            this.logVerbose("Lookup:", url);
            return await withTimeout(
                (async () => {
                    const response = await fetch(url, {
                        headers: { "User-Agent": USER_AGENT, ...headers },
                    });
                    if (!response.ok) {
                        this.logVerbose(`Lookup failed (HTTP ${response.status}):`, url);
                        return null;
                    }
                    return response.json();
                })(),
                REQUEST_TIMEOUT_MS,
            );
        } catch (error) {
            this.logVerbose("Lookup error:", url, error);
            return null;
        }
    }
}
