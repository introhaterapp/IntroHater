-- introhater.lua - Skip intros, recaps, credits & previews using IntroHater
-- version: 1.0.1
--
-- Fetches segment timestamps for the currently playing TV episode (or movie)
-- from the IntroHater API (https://introhater.com/api/v1/segments/<id>) and
-- provides:
--   * auto-skip of intros & recaps (on by default; set auto_skip=no for
--     prompt-only mode, or toggle with the introhater-toggle-auto-skip key)
--   * an on-screen "Skip <segment>" prompt while a segment is playing
--   * keybindings to skip each segment type, or the current/next segment
--
-- The v1 read API is keyless (public reads, Dec 2026): this script never
-- sends an API key or any other credential.
--
-- Identification (IntroHater's database is keyed by IMDB id, so an IMDB id
-- is required; there is no TMDB route into this API):
--   1. the `introhater-imdb_id` script option (manual override), else
--   2. an IMDB id (tt1234567) found in the filename, then in the full path
--      (folder names count: "Show {imdb-tt0212671}/episode.mkv" works), else
--   3. if auto_search is on, the title parsed from the filename is looked up
--      via IntroHater's own public search (GET /api/search) and the best
--      matching result's IMDB id is used. This is a heuristic: see README.
-- TV episodes also need season/episode, parsed from the filename
-- (S01E02 or 1x02 or "Season 1 Episode 2"), or set via script options.
-- Files with no IMDB id and no parseable/searchable title cannot be matched.
--
-- Config: script-opts/introhater.conf  (see introhater.conf.example)
--
-- Requires mpv >= 0.33 (mp.utils.parse_json, mp.command_native_async) and
-- curl on PATH (present on macOS/Linux by default; on Windows mpv scripts
-- need curl.exe reachable, e.g. the one shipping with Windows 10/11).
-- Written in the Lua 5.1 subset mpv uses (same as other mpv scripts).

local utils = require "mp.utils"

-- ---------------------------------------------------------------------------
-- defaults (overridable via script-opts/introhater.conf)
-- ---------------------------------------------------------------------------
local o = {
    api_url = "https://introhater.com/api/v1/segments", -- + "/" .. video_id
    search_url = "https://introhater.com/api/search",   -- + "?q=" .. title
    auto_search = "yes",     -- look the title up when no IMDB id is found
    imdb_id = "",            -- manual override
    season = "",             -- manual override for TV
    episode = "",            -- manual override for TV
    auto_skip = "yes",       -- auto-skip intro & recap segments (default on)
    auto_skip_types = "intro,recap",
    key_skip_intro = "Alt+i",
    key_skip_recap = "Alt+r",
    key_skip_credits = "Alt+c",
    key_skip_preview = "Alt+p",
    key_skip_next = "n",
    key_toggle_auto_skip = "Alt+a",
    show_osd = "yes",        -- OSD notifications / skip prompt
    prompt_secs = "6",       -- how long the "Skip ..." prompt stays up
    retry_secs = "5",        -- base delay before retrying a failed fetch
    max_retries = "3",
}

local function read_opts()
    local prefix = "introhater-"
    for name, _ in pairs(o) do
        local v = mp.get_opt(prefix .. name)
        if v ~= nil then
            o[name] = tostring(v)
        end
    end
end

-- ---------------------------------------------------------------------------
-- state
-- ---------------------------------------------------------------------------
local ih = {
    segments = {},           -- flat list: {kind=, start=, end=} in seconds
    segments_by_kind = {},   -- kind -> list of segments
    file_key = nil,          -- filename (cache key)
    video_id = nil,          -- resolved "tt1234567:1:2" (or bare "tt1234567")
    loaded = false,          -- data fetched for current file
    cache = {},              -- file_key -> segments list
    search_cache = {},       -- file_key -> imdb_id ("" for "no match")
    retry_timer = nil,
    retry_count = 0,
    last_fetch_error = nil,
    seek_grace_until = 0,    -- skip grace after a skip/manual seek
    prompted_key = nil,      -- segment key the prompt was last shown for
    auto_skip = false,
}

-- forward declarations (Lua locals are not hoisted)
local build_segments, fetch_segments, schedule_retry, on_tick

local function log(...)
    mp.msg.log("info", string.format(...))
end

local function fmt_time(secs)
    if secs == nil then return "?" end
    local s = math.floor(secs + 0.5)
    if s < 0 then s = 0 end
    local h = math.floor(s / 3600)
    local m = math.floor((s % 3600) / 60)
    local sec = s % 60
    if h > 0 then
        return string.format("%d:%02d:%02d", h, m, sec)
    end
    return string.format("%d:%02d", m, sec)
end

local function kind_label(kind)
    return kind:sub(1, 1):upper() .. kind:sub(2)
end

-- ---------------------------------------------------------------------------
-- identification: imdb id + season/episode from filename, path & options
-- ---------------------------------------------------------------------------
local function split_csv(s)
    local out = {}
    for part in string.gmatch(s or "", "[^,]+") do
        local p = part:gsub("^%s+", ""):gsub("%s+$", "")
        if p ~= "" then out[#out + 1] = p end
    end
    return out
end

-- returns season, episode or nil, nil
local function split_season_episode(s)
    local se, ep = string.match(s, "[Ss]%s*(%d+)%s*[Ee]%s*(%d+)")
    if not se then
        se, ep = string.match(s, "(%d+)%s*[xX]%s*(%d+)")
    end
    if not se then
        se, ep = string.match(s, "[Ss]eason%s+(%d+)%s+[Ee]pisode%s+(%d+)")
    end
    return se, ep
end

local function find_imdb_id(s)
    if not s or s == "" then return nil end
    -- IMDB ids are tt + 7 or 8 digits
    return string.match(s, "tt%d%d%d%d%d%d%d%d?%f[^%d]")
        or string.match(s, "tt%d%d%d%d%d%d%d%d?$")
end

-- filename, path and media_title are the strings identification may scan;
-- opts are explicit overrides. Returns imdb_id, season, episode (strings,
-- season/episode normalized without leading zeros) or nils.
local function identify(filename, path, media_title)
    local imdb_id = o.imdb_id
    local season, episode = o.season, o.episode

    if imdb_id == "" then
        imdb_id = find_imdb_id(filename) or find_imdb_id(path) or ""
    end
    if season == "" or episode == "" then
        local se, ep = split_season_episode(filename or "")
        if not se then se, ep = split_season_episode(media_title or "") end
        if not se then se, ep = split_season_episode(path or "") end
        if se then
            if season == "" then season = tostring(tonumber(se)) end
            if episode == "" then episode = tostring(tonumber(ep)) end
        end
    end
    if imdb_id == "" then imdb_id = nil end
    if season == "" then season = nil end
    if episode == "" then episode = nil end
    return imdb_id, season, episode
end

local function urlencode(s)
    s = tostring(s)
    s = s:gsub("([^%w%-_%.~])", function(c)
        return string.format("%%%02X", string.byte(c))
    end)
    return s
end

-- Parse a searchable title (and year / TV-ness) out of a filename, the same
-- way release names are structured: the title is everything before the
-- first season/episode marker, year, or technical tag.
local function parse_title_for_search(filename)
    local base = (filename or ""):gsub("%.[%w]+$", "") -- strip extension

    local t = base
    t = t:gsub("%[[^%]]*%]", " ")          -- [group] tags
    t = t:gsub("%{[^%}]*}", " ")           -- {imdb-...} style tags
    t = t:gsub("tt%d+", " ")               -- a bare imdb id is not a title
    t = t:gsub("[._]", " ")                -- separators
    t = t:gsub("%s+", " "):gsub("^%s+", ""):gsub("%s+$", "")

    local cut_pos = nil
    local is_tv = false
    local function consider(pos, tv)
        if pos and (cut_pos == nil or pos < cut_pos) then
            cut_pos = pos
            if tv then is_tv = true end
        end
    end

    consider(t:find("[Ss]%d+[Ee]%d+"), true)
    consider(t:find("%d+[xX]%d+"), true)

    -- year: the last plausible 4-digit group wins (titles can contain
    -- digits; the release year sits before the technical suffix)
    local year, year_pos
    for p, y in t:gmatch("()(%d%d%d%d)") do
        local yv = tonumber(y)
        if yv and yv >= 1900 and yv <= 2100 then
            year, year_pos = y, p
        end
    end
    if year_pos then
        local before = t:sub(1, year_pos - 1):gsub("%s+", "")
        if before == "" then
            year = nil -- numeric title ("1917 1080p"): digits are the title
        elseif year_pos > 1 then
            consider(year_pos, false)
        end
    end

    local tl = t:lower()
    local tech = { "1080p", "720p", "2160p", "480p", "4k", "web%-dl",
        "webrip", "bluray", "hdtv", "x264", "x265", "hevc", "h264", "h265",
        "aac", "ac3", "dts" }
    for _, pat in ipairs(tech) do
        local ti = tl:find(pat)
        if ti then
            consider(ti, false)
            break
        end
    end

    if cut_pos then
        t = t:sub(1, cut_pos - 1)
    end

    -- drop leftover pure-number words (episode-only numbers etc.), unless
    -- nothing else survived (numeric titles again)
    local out, digit_out = {}, {}
    for w in t:gmatch("%S+") do
        local wl = w:lower():gsub("[^%w%.]", "")
        if wl ~= "" and not wl:match("^%d+$") then
            out[#out + 1] = w
        elseif wl ~= "" then
            digit_out[#digit_out + 1] = w
        end
    end
    t = table.concat(out, " ")
    if t == "" then
        t = table.concat(digit_out, " ")
    end
    return t, year, is_tv
end

-- Pick the best /api/search result for what we are playing. Heuristic, and
-- documented as such: an episode-shaped filename wants a series, a result
-- IntroHater already has segments for beats one it doesn't, and a matching
-- year beats a mismatch. Ties keep the API's own ordering.
local function pick_search_result(results, want_series, year)
    local best, best_score = nil, nil
    if type(results) ~= "table" then return nil end
    for _, r in ipairs(results) do
        if type(r) == "table" and r.imdbID then
            local score = 0
            if want_series then
                if r.Type == "series" then score = score + 4 end
                if r.Type == "movie" then score = score - 2 end
            end
            if r.inCatalog then score = score + 2 end
            if year and r.Year and tostring(r.Year):sub(1, 4) == year then
                score = score + 2
            end
            if best == nil or score > best_score then
                best, best_score = r, score
            end
        end
    end
    return best
end

-- ---------------------------------------------------------------------------
-- segment handling
-- ---------------------------------------------------------------------------
-- IntroHater labels -> the kinds this script acts on. The API stores
-- Intro / Recap / Credits / Preview / Outro; OP and ED show up in data
-- imported from anime-oriented sources.
local LABEL_KINDS = {
    intro = "intro", op = "intro",
    recap = "recap",
    credits = "credits", outro = "credits", ed = "credits",
    preview = "preview",
}

local function normalize_label(label)
    local l = tostring(label or "Intro"):lower()
    return LABEL_KINDS[l] or l
end

-- Turn a v1 API response (a JSON array of {start, end, label, ...}, times
-- in seconds) into the flat segment list. When the request was for a bare
-- IMDB id, the API answers with the whole series merged and each segment
-- tagged with its own videoId; only segments that belong to exactly the
-- requested id are usable for playback, the rest are dropped (an episode
-- we cannot name must not produce skip windows).
build_segments = function(data, requested_id)
    local duration = mp.get_property_number("duration") or 0
    local segments = {}
    if type(data) == "table" then
        for _, seg in ipairs(data) do
            if type(seg) == "table" and type(seg.start) == "number" then
                if seg.videoId == nil or seg.videoId == requested_id then
                    local fin = seg["end"]
                    if type(fin) ~= "number" or fin <= seg.start then
                        fin = nil -- runs to the end of the file
                    end
                    if fin and duration > 0 and fin > duration then
                        fin = duration
                    end
                    segments[#segments + 1] = {
                        kind = normalize_label(seg.label),
                        start = seg.start,
                        ["end"] = fin,
                    }
                end
            end
        end
    end
    table.sort(segments, function(a, b)
        if a.start == b.start then
            return (a["end"] or math.huge) < (b["end"] or math.huge)
        end
        return a.start < b.start
    end)
    ih.segments = segments
    ih.segments_by_kind = {}
    for _, seg in ipairs(segments) do
        local by = ih.segments_by_kind[seg.kind]
        if not by then
            by = {}
            ih.segments_by_kind[seg.kind] = by
        end
        by[#by + 1] = seg
    end
    return segments
end

local function segment_contains(seg, pos)
    local e = seg["end"] or math.huge
    return pos >= seg.start and pos < e
end

local function current_segment(pos)
    for _, seg in ipairs(ih.segments) do
        if segment_contains(seg, pos) then return seg end
    end
    return nil
end

local function next_segment_after(pos)
    local best = nil
    for _, seg in ipairs(ih.segments) do
        if seg.start > pos then
            if best == nil or seg.start < best.start then best = seg end
        end
    end
    return best
end

local function duration()
    return mp.get_property_number("duration") or 0
end

local function do_skip(seg)
    if seg == nil then return false end
    local target = seg["end"]
    if target == nil or target == math.huge then
        target = duration()
    end
    local pos = mp.get_property_number("time-pos") or 0
    if target <= pos then return false end
    local max = duration()
    if max > 0 and target >= max - 0.2 then
        target = math.max(0, max - 0.1)
    end
    mp.set_property("pause", "no")
    mp.commandv("seek", tostring(target), "absolute", "exact")
    ih.seek_grace_until = mp.get_time() + 1.5
    ih.prompted_key = nil
    if o.show_osd == "yes" then
        if seg["end"] == nil or seg["end"] == math.huge then
            mp.osd_message(string.format("Skipped %s -> end",
                kind_label(seg.kind)), 1.2)
        else
            mp.osd_message(string.format("Skipped %s -> %s",
                kind_label(seg.kind), fmt_time(seg["end"])), 1.2)
        end
    end
    return true
end

local function skip_kind(kind)
    local pos = mp.get_property_number("time-pos") or 0
    local list = ih.segments_by_kind[kind] or {}
    for _, seg in ipairs(list) do
        if segment_contains(seg, pos) then
            if do_skip(seg) then return end
        end
    end
    local next_seg = nil
    for _, seg in ipairs(list) do
        if seg.start > pos then
            if next_seg == nil or seg.start < next_seg.start then
                next_seg = seg
            end
        end
    end
    if next_seg then
        do_skip(next_seg)
        return
    end
    if o.show_osd == "yes" then
        mp.osd_message("IntroHater: no " .. kind .. " segment", 1.5)
    end
end

local function skip_next()
    local pos = mp.get_property_number("time-pos") or 0
    local seg = current_segment(pos)
    if seg and do_skip(seg) then return end
    local nxt = next_segment_after(pos)
    if nxt and do_skip(nxt) then return end
    if o.show_osd == "yes" then
        mp.osd_message("IntroHater: nothing to skip", 1.5)
    end
end

-- ---------------------------------------------------------------------------
-- prompt + auto-skip (one periodic tick drives both)
-- ---------------------------------------------------------------------------
local function auto_skip_wanted(kind)
    for _, k in ipairs(split_csv(o.auto_skip_types)) do
        if k:lower() == kind then return true end
    end
    return false
end

on_tick = function()
    if not ih.loaded or #ih.segments == 0 then return end
    local pos = mp.get_property_number("time-pos")
    if pos == nil then return end
    local seg = current_segment(pos)
    if seg == nil then
        ih.prompted_key = nil -- left all segments: re-arm the prompt
        return
    end
    if mp.get_time() < ih.seek_grace_until then return end

    if ih.auto_skip and auto_skip_wanted(seg.kind)
        and seg["end"] ~= nil and seg["end"] ~= math.huge
        and not mp.get_property_bool("pause") then
        do_skip(seg) -- never auto-skip to EOF, never while paused
        return
    end

    local key = seg.kind .. "@" .. tostring(seg.start)
    if o.show_osd == "yes" and ih.prompted_key ~= key then
        ih.prompted_key = key
        mp.osd_message(string.format("IntroHater: Skip %s  [%s]",
            kind_label(seg.kind), o.key_skip_next),
            tonumber(o.prompt_secs) or 6)
    end
end

local function toggle_auto_skip()
    ih.auto_skip = not ih.auto_skip
    mp.osd_message("IntroHater: auto-skip " ..
        (ih.auto_skip and "ON" or "OFF"), 1.2)
end

-- ---------------------------------------------------------------------------
-- API fetch (curl subprocess; keyless; cached per file; retry with backoff)
-- ---------------------------------------------------------------------------
local function on_fetch_result(status, stdout, file_key, video_id)
    if file_key ~= ih.file_key then return end -- stale (file changed)
    ih.retry_timer = nil
    if status ~= 0 then
        ih.last_fetch_error = "curl exit " .. tostring(status)
        schedule_retry(file_key, video_id)
        return
    end
    -- parse the "\n<code>" trailer appended by curl -w
    local http_code = tonumber(string.match(stdout or "", "\n(%d+)$")) or 0
    local body = string.gsub(stdout or "", "\n%d+$", "")
    if http_code == 404 then
        ih.loaded = true
        ih.retry_count = 0
        build_segments({}, video_id)
        if o.show_osd == "yes" then
            mp.osd_message("IntroHater: no segments for this episode", 2)
        end
        return
    end
    if http_code ~= 200 then
        ih.last_fetch_error = "HTTP " .. tostring(http_code)
        schedule_retry(file_key, video_id)
        return
    end
    local ok, data = pcall(utils.parse_json, body)
    if not ok or type(data) ~= "table" then
        ih.last_fetch_error = "invalid JSON"
        schedule_retry(file_key, video_id)
        return
    end
    ih.retry_count = 0
    ih.loaded = true
    ih.cache[file_key] = data
    local segments = build_segments(data, video_id)
    if o.show_osd == "yes" then
        if #segments == 0 then
            mp.osd_message("IntroHater: no segments for this episode", 2)
        else
            mp.osd_message(string.format(
                "IntroHater: %d segment(s) loaded", #segments), 1.5)
        end
    end
end

schedule_retry = function(file_key, video_id)
    if file_key ~= ih.file_key then return end
    if ih.retry_count >= (tonumber(o.max_retries) or 3) then
        if o.show_osd == "yes" then
            mp.osd_message("IntroHater: fetch failed, giving up", 2.5)
        end
        return
    end
    ih.retry_count = ih.retry_count + 1
    local delay = (tonumber(o.retry_secs) or 5) * (2 ^ (ih.retry_count - 1))
    log("fetch failed (%s), retrying in %ds", ih.last_fetch_error, delay)
    ih.retry_timer = mp.add_timeout(delay, function()
        ih.retry_timer = nil
        fetch_segments(file_key, video_id)
    end)
end

fetch_segments = function(file_key, video_id)
    if file_key ~= ih.file_key then return end
    if ih.cache[file_key] then
        ih.loaded = true
        build_segments(ih.cache[file_key], video_id)
        return
    end
    local url = o.api_url .. "/" .. video_id
    local args = {
        "curl", "-s", "--max-time", "10", "-w", "\n%{http_code}", url,
    }
    mp.command_native_async({ name = "subprocess", args = args, capture_stdout = true },
        function(success, res)
            if not success or not res then
                on_fetch_result(1, nil, file_key, video_id)
                return
            end
            on_fetch_result(res.status or 0, res.stdout or "", file_key, video_id)
        end)
end

-- Title search fallback (GET /api/search): resolve an IMDB id from the
-- parsed filename title, then fetch segments with it.
local function search_then_fetch(file_key, filename, season, episode)
    if ih.search_cache[file_key] ~= nil then
        local cached = ih.search_cache[file_key]
        if cached ~= "" then
            local video_id = cached
            if season and episode then
                video_id = cached .. ":" .. season .. ":" .. episode
            end
            ih.video_id = video_id
            fetch_segments(file_key, video_id)
        end
        return
    end
    local title, year, is_tv = parse_title_for_search(filename)
    if not title or title == "" then
        if o.show_osd == "yes" then
            mp.osd_message(
                "IntroHater: could not parse a title from the filename", 3)
        end
        return
    end
    local url = o.search_url .. "?q=" .. urlencode(title)
    local args = { "curl", "-s", "--max-time", "10", "-w", "\n%{http_code}", url }
    mp.command_native_async({ name = "subprocess", args = args, capture_stdout = true },
        function(success, res)
            if file_key ~= ih.file_key then return end -- stale
            if not success or not res or (res.status or 0) ~= 0 then
                if o.show_osd == "yes" then
                    mp.osd_message("IntroHater: title search failed", 2.5)
                end
                return
            end
            local stdout = res.stdout or ""
            local http_code = tonumber(string.match(stdout, "\n(%d+)$")) or 0
            local body = string.gsub(stdout, "\n%d+$", "")
            if http_code ~= 200 then
                if o.show_osd == "yes" then
                    mp.osd_message("IntroHater: title search failed", 2.5)
                end
                return
            end
            local ok, data = pcall(utils.parse_json, body)
            local found = nil
            if ok and type(data) == "table" then
                local want_series = (season ~= nil and episode ~= nil) or is_tv
                local r = pick_search_result(data.Search, want_series, year)
                if r then found = r.imdbID end
            end
            ih.search_cache[file_key] = found or ""
            if not found then
                if o.show_osd == "yes" then
                    mp.osd_message(string.format(
                        "IntroHater: no match for \"%s\"", title), 3)
                end
                return
            end
            log("title search matched %s -> %s", title, found)
            local video_id = found
            if season and episode then
                video_id = found .. ":" .. season .. ":" .. episode
            end
            ih.video_id = video_id
            fetch_segments(file_key, video_id)
        end)
end

-- ---------------------------------------------------------------------------
-- file load lifecycle
-- ---------------------------------------------------------------------------
local function on_file_loaded()
    read_opts() -- script-opts can be set per file / playlist entry
    local path = mp.get_property("path") or ""
    local filename = mp.get_property("filename") or ""
    local media_title = mp.get_property("media-title") or ""
    local file_key = filename

    ih.file_key = file_key
    ih.video_id = nil
    ih.loaded = false
    ih.segments = {}
    ih.segments_by_kind = {}
    ih.retry_count = 0
    ih.prompted_key = nil
    if ih.retry_timer then ih.retry_timer:kill() end
    ih.retry_timer = nil

    local imdb_id, season, episode = identify(filename, path, media_title)

    if imdb_id then
        local video_id = imdb_id
        if season and episode then
            video_id = imdb_id .. ":" .. season .. ":" .. episode
        end
        ih.video_id = video_id
        fetch_segments(file_key, video_id)
        return
    end

    if o.auto_search == "yes" then
        search_then_fetch(file_key, filename, season, episode)
    elseif o.show_osd == "yes" then
        mp.osd_message(
            "IntroHater: no IMDB id in filename (see README)", 3.5)
    end
end

-- ---------------------------------------------------------------------------
-- bindings
-- ---------------------------------------------------------------------------
read_opts() -- must run before bind() reads o.key_* values

local function bind(keys, name, fn)
    if keys and keys ~= "" then
        mp.add_key_binding(keys, name, fn)
    end
end

bind(o.key_skip_intro, "introhater-skip-intro", function() skip_kind("intro") end)
bind(o.key_skip_recap, "introhater-skip-recap", function() skip_kind("recap") end)
bind(o.key_skip_credits, "introhater-skip-credits", function() skip_kind("credits") end)
bind(o.key_skip_preview, "introhater-skip-preview", function() skip_kind("preview") end)
bind(o.key_skip_next, "introhater-skip-next", skip_next)
bind(o.key_toggle_auto_skip, "introhater-toggle-auto-skip", toggle_auto_skip)

-- ---------------------------------------------------------------------------
-- init
-- ---------------------------------------------------------------------------
ih.auto_skip = (o.auto_skip == "yes")
mp.add_periodic_timer(0.5, on_tick)
mp.register_event("file-loaded", on_file_loaded)
mp.register_event("end-file", function()
    ih.file_key = nil
    ih.loaded = false
    ih.segments = {}
    ih.segments_by_kind = {}
    ih.prompted_key = nil
end)

-- debug hook: expose internals for the test harness (no-op in real mpv)
if mp.get_opt("introhater-debug") == "yes" then
    _G.__introhater_debug = function()
        return {
            state = ih,
            options = o,
            identify = identify,
            find_imdb_id = find_imdb_id,
            split_season_episode = split_season_episode,
            parse_title_for_search = parse_title_for_search,
            pick_search_result = pick_search_result,
            normalize_label = normalize_label,
            build_segments = build_segments,
            current_segment = current_segment,
            next_segment_after = next_segment_after,
            on_tick = on_tick,
        }
    end
end

log("loaded (IntroHater 1.0.1)")
