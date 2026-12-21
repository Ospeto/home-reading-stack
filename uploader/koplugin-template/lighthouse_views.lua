--[[--
Page models for the plugin's two full-screen views.

A page model is a plain Lua table describing what a screen shows - its title,
its bands, its rows and its footer - with no widget, no socket and no KOReader
require anywhere in it. `lighthouse_page.lua` turns one model into widgets, and
the repository's off-device suite asserts the models directly, so what a screen
*contains* is proved without a device.

Two models exist, and they are the two things the captain asked for:

  * `Views.statsModel` - the whole reading-statistics screen on ONE page:
    a four-cell headline strip, the library and year bands side by side, up to
    three currently-reading rows, one compact 52-week heatmap and up to three
    recent sessions. Every number comes from `GET /api/kosync/stats`; nothing is
    recomputed here and nothing is invented. A value the payload did not carry
    removes its row or cell instead of printing a placeholder.
  * `Views.libraryModel` - the library with its Books / Authors / Series switch,
    which is the grouping the captain chose (inside Browse, not a menu entry).

Row shape (both models):

    { kind = "reading"|"action"|"plain",
      title = "Spice and Wolf",
      secondary = "Isuna Hasekura · 21 books · 9 read",
      value = "43%",          -- right-hand column, bold
      value_sub = "9 / 21",   -- optional second line: the read fraction
      ratio = 0.43,           -- draws a pixel progress bar when non-nil
      action = { kind = "book", entry = entry },
      bold = true }

`action` is data, not a closure: the renderer decides what tapping a row does,
which keeps every model comparable in a test.
]]

local Stats = require("lighthouse_stats")
local Status = require("lighthouse_status")
local Ui = require("lighthouse_ui")
local Queue = require("lighthouse_queue")

local Views = {}

--- Chrome labels, overridable by the caller so `main.lua` can translate them.
-- The model layer itself has no gettext: KOReader's `_` only exists inside the
-- reader, and a pure module that cannot be loaded off-device cannot be tested.
Views.LABELS = {
    books = "BOOKS",
    authors = "AUTHORS",
    series = "SERIES",
    library = "Library",
    reading_stats = "Reading stats",
    total = "TOTAL",
    streak = "STREAK",
    today = "TODAY",
    this_week = "THIS WEEK",
    library_band = "LIBRARY",
    year_band = "YEAR",
    unread = "Unread",
    reading = "Reading",
    finished = "Finished",
    stale = "Stale 30d+",
    books_done = "Books done",
    hours = "Hours",
    sessions = "Sessions",
    longest_streak = "Longest streak",
    currently_reading = "CURRENTLY READING",
    activity = "ACTIVITY",
    recent_sessions = "RECENT SESSIONS",
    last_52_weeks = "LAST 52 WEEKS",
    books_upper = "BOOKS",
    search = "Search library…",
    search_short = "Search",
    next_page = "Next page",
    prev_page = "Prev",
    next_page_short = "Next",
    page = "Page %d of %d",
    page_compact = "Page %d / %d",
    clear_filter = "Clear",
    on_device = "On device",
    sort_newest = "Newest",
    sort_title = "A–Z",
    sort_author = "Author",
    sort_series = "Series",
    filter_unread = "Unread",
    heat_less = "Less",
    heat_more = "More",
    jump_az = "A–Z",
    all_books = "All books",
    grouped_by_series = "Grouped by series",
    grouped_by_author = "Grouped by author",
    not_started = "not started",
    done = "done",
    unread_value = "Unread",
    books_count = "%s books",
    read_count = "%s read",
    read_of_books = "%s / %s",
    average_day = "%d min on an average day",
    detail_on_web = "detail on web",
    last_n = "LAST %d",
    untitled = "Untitled",
    az = "A–Z",
    no_series = "No series in this library yet",
    no_authors = "No authors in this library yet",
    author_count = "%s authors",
    series_count = "%s series",
    reading_shelf = "Currently reading",
    highlights = "Highlights",
    synopsis = "SYNOPSIS",
    open_book = "Open book",
    details_short = "Details",
    rescan = "Rescan",
    open_short = "Open",
    download_epub = "Download EPUB",
    download_short = "Download",
    download_again = "Download again",
    full_synopsis = "Full synopsis",
    next_unread = "Next unread",
    highlights_count = "Highlights (%s)",
    highlights_plural = "%s highlights",
    highlights_singular = "1 highlight",
    no_synopsis = "No synopsis available.",
    book_missing = "Book file is missing from this device",
    file_missing_short = "Missing",
    local_progress_note = "Progress read from this device",
    device_only_notice = "This device only - the server could not be reached.",
    newest_first = "Newest first",
    offline = "Offline",
    note_prefix = "Note: %s",
    page_short = "p. %s",
    tags_label = "Tags: %s",
    last_device = "Last device: %s",
    unknown_author = "Unknown",
    in_progress_count = "%s in progress",
    no_epub = "No EPUB download",
    device_storage = "Device storage",
    storage_summary = "%s free of %s (%d%% used)",
    finished_reclaimable = "%s in %d finished books",
    finished_reclaimable_singular = "%s in 1 finished book",
    no_finished_local = "No finished books on device",
    remove_short = "Remove",
    in_queue = "Queued",
    downloading = "Downloading %1 of %2",
    batch_done = "Downloaded %1 of %2",
    batch_stopped = "Stopped after %1 of %2",
    overflow_empty = "No actions for this screen",
    queue_title = "Download queue",
    queue_title_count = "Download queue (%s)",
    queue_empty = "Your download queue is empty",
    queue_empty_detail = "Long-press any book or tap Add to queue on a book card to save it for later.",
    download_all = "Download all (%s)",
    clear_queue = "Clear queue",
    retry_failed = "Retry failed (%s)",
    last_batch_failures = "LAST BATCH FAILURES",
    retry_short = "Retry",
    browse_library = "Browse library",
    discover_title = "Discover & Filter",
    quick_filters = "QUICK FILTERS",
    sort_order = "SORT ORDER",
    recent_searches = "RECENT SEARCHES",
    type_search = "Search by title, author…",
    type_search_short = "Keyboard",
    filter_all = "All books",
    filter_on_device = "On device",
    filter_burmese = "Burmese",
    jump_title = "Jump to letter / script",
    latin_letters = "LATIN A–Z",
    myanmar_letters = "MYANMAR က–အ",
    full_synopsis_title = "Synopsis",
    add_to_queue = "Add to queue",
    remove_from_queue = "Remove from queue",
    back_label = "Back",
    menu_summary = "Commands",
}

--- Merges caller-supplied labels over the built-in English ones.
-- A list value (the month names) is passed through as the caller gave it.
-- @tparam table[opt] labels
-- @treturn table
function Views.labels(labels)
    -- The relative-time, clock and duration wording lives in exactly one place
    -- (`Ui.TIME_LABELS`) because `Ui` is what formats those lines; copying it
    -- here as well is what the review flagged as three definitions of the same
    -- words. A caller's translation still wins over both.
    local merged = {}
    for key, value in pairs(Ui.TIME_LABELS) do merged[key] = value end
    for key, value in pairs(Views.LABELS) do merged[key] = value end
    if type(labels) == "table" then
        for key, value in pairs(labels) do
            if type(value) == "string" and value ~= "" then
                merged[key] = value
            elseif type(value) == "table" then
                merged[key] = value
            end
        end
    end
    return merged
end

-- ----------------------------------------------------------------------------
-- Small shared formatters
-- ----------------------------------------------------------------------------

--- "4d" / "18 d": a streak length sized for a headline cell.
-- @param days number|nil
-- @treturn string|nil
local function streakCell(days)
    local value = Status.num(days)
    if not value then return nil end
    return string.format("%dd", math.floor(value + 0.5))
end

--- The right-hand value column for a book's progress.
-- Shape carries the state on e-ink: a percentage while reading, a check when
-- finished, the word itself when the book has never been opened. The ratio comes
-- back alongside so the row can draw a bar without re-deriving it.
-- @tparam table session normalized KOSync session, or nil
-- @treturn string value
-- @treturn number|nil ratio
function Views.progressValue(session, labels)
    local text = labels or Views.LABELS
    if type(session) ~= "table" then return text.unread_value, nil end
    local percentage = Status.num(session.percentage) or 0
    if percentage >= 0.99 then return Ui.GLYPH.done, 1 end
    if percentage <= 0 then return "0%", 0 end
    return string.format("%d%%", math.floor(percentage * 100 + 0.5)), percentage
end

--- Secondary line for a catalog book row: author, then series.
-- @tparam table entry OPDS entry
-- @treturn string
function Views.bookSecondary(entry)
    if type(entry) ~= "table" then return "" end
    local series_index = Status.num(entry.series_index)
    return Ui.secondaryLine{
        authors = Status.str(entry.authors),
        series = Status.str(entry.series),
        series_index = series_index
            and string.format("%02d", math.floor(series_index + 0.5))
            or nil,
    }
end

-- ----------------------------------------------------------------------------
-- Reading stats - one page
-- ----------------------------------------------------------------------------

--- The four headline cells: total time, streak, today, this week.
-- A cell whose number the payload did not carry is dropped rather than shown as
-- a placeholder, so an older server produces a three-cell strip instead of a
-- row of dashes.
-- @tparam table stats normalized stats from `lighthouse_stats`
-- @tparam table text labels
-- @treturn table array of { label, value }
function Views.heroCells(stats, text)
    local labels = text or Views.LABELS
    local time = type(stats) == "table" and stats.time or nil
    local streaks = type(stats) == "table" and stats.streaks or nil
    local cells = {}

    local total = time and Stats.formatHours(time.totalHours)
    if total then cells[#cells + 1] = { label = labels.total, value = total } end

    local streak = streaks and streakCell(streaks.current)
    if streak then cells[#cells + 1] = { label = labels.streak, value = streak } end

    local today = time and Stats.formatDuration(time.todaySeconds)
    if today then cells[#cells + 1] = { label = labels.today, value = today } end

    local week = time and Stats.formatDuration(time.thisWeekSeconds)
    if week then cells[#cells + 1] = { label = labels.this_week, value = week } end

    return cells
end

--- The LIBRARY column of the two-column band.
-- @tparam table stats normalized stats
-- @tparam table text labels
-- @treturn table|nil { heading, rows = { { label, value } } }
function Views.libraryBand(stats, text)
    local labels = text or Views.LABELS
    local health = type(stats) == "table" and stats.health or nil
    if type(health) ~= "table" then return nil end

    local rows = {}
    local function addRow(label, value)
        if value == nil then return end
        rows[#rows + 1] = { label = label, value = value }
    end
    addRow(labels.unread, Ui.formatThousands(health.unread))
    addRow(labels.reading, Ui.formatThousands(health.reading))
    addRow(labels.finished, Ui.formatThousands(health.finished))
    addRow(labels.stale, Ui.formatThousands(health.stale))
    if #rows == 0 then return nil end

    local heading = labels.library_band
    local total = Ui.formatThousands(health.total)
    if total then heading = heading .. Ui.GLYPH.separator .. total end
    return { heading = heading, rows = rows }
end

--- The YEAR column of the two-column band.
-- @tparam table stats normalized stats
-- @tparam table text labels
-- @tparam number[opt] year the year to name in the heading
-- @treturn table|nil { heading, rows }
function Views.yearBand(stats, text, year)
    local labels = text or Views.LABELS
    if type(stats) ~= "table" then return nil end

    local rows = {}
    local function addRow(label, value)
        if value == nil then return end
        rows[#rows + 1] = { label = label, value = value }
    end
    addRow(labels.books_done, Stats.formatCount(stats.finishedThisYear))
    addRow(labels.hours, stats.time and Stats.formatHours(stats.time.totalHours))
    addRow(labels.sessions, Ui.formatThousands(stats.sessionCount))
    addRow(labels.longest_streak, stats.streaks and streakCell(stats.streaks.best))
    if #rows == 0 then return nil end

    local heading = labels.year_band
    local named = tonumber(year) or (stats.goal and tonumber(stats.goal.year))
    if named then heading = heading .. " " .. string.format("%d", math.floor(named)) end
    return { heading = heading, rows = rows }
end

--- One "currently reading" row: cover, title, author + last read, percent.
-- @tparam table session normalized KOSync session
-- @param now current unix seconds
-- @tparam table[opt] text labels
-- @treturn table|nil row model
function Views.readingRow(session, now, text)
    local labels = text or Views.LABELS
    if type(session) ~= "table" then return nil end
    local title = Status.str(session.title)
    if title == "" then title = Status.str(session.filename) end
    if title == "" then return nil end
    local authors = Status.str(session.authors)
    local when = Ui.relativeWhen(Status.num(session.timestamp), now, labels)
    local percentage = Status.num(session.percentage) or 0
    return {
        kind = "reading",
        title = title,
        secondary = Ui.join({ authors, when }),
        value = string.format("%d%%", math.floor(percentage * 100 + 0.5)),
        ratio = percentage,
        cover_id = Status.num(session.book_id),
        action = { kind = "book", entry = session },
    }
end

--- One recent-session row: title, when / duration / device, duration again.
-- Informational only: a session is not a catalog row, so the row carries no
-- action and tapping it opens nothing.
-- @tparam table session a `recentSessions` entry from `/api/kosync/stats`
-- @tparam table today broken-down local time of "now"
-- @tparam table[opt] text labels
-- @treturn table|nil row model
function Views.sessionRow(session, today, text)
    local labels = text or Views.LABELS
    if type(session) ~= "table" then return nil end
    local title = Status.str(session.title)
    if title == "" then return nil end
    local duration = Status.num(session.durationSeconds)
    local when = nil
    local start_time = Status.num(session.startTime)
    if start_time then
        local ok, parts = pcall(os.date, "*t", start_time)
        if ok and type(parts) == "table" then when = Ui.clockLine(parts, today, labels) end
    end
    local secondary = Ui.join({
        when,
        Status.str(session.device),
    })
    return {
        kind = "plain",
        title = title,
        secondary = secondary,
        value = duration and Stats.formatDuration(duration) or nil,
        bold = false,
    }
end

--- Month axis labels for the activity heatmap (oldest -> newest).
-- @tparam table[opt] heatmap_days normalized heatmap entries
-- @tparam table[opt] today os.date("*t") table
-- @number[opt] weeks number of columns drawn
-- @tparam table text labels
-- @treturn table array of short month names
local function heatmapMonths(heatmap_days, today, weeks, text)
    local month_names = type(text) == "table" and type(text.months) == "table"
        and #text.months == 12 and text.months or Ui.TIME_LABELS.months
    local end_month
    if type(heatmap_days) == "table" then
        for day_index = #heatmap_days, 1, -1 do
            local day = heatmap_days[day_index]
            local date_str = type(day) == "table" and type(day.date) == "string" and day.date or nil
            local month_num = date_str and tonumber(date_str:match("^%d%d%d%d%-(%d%d)%-%d%d$")) or nil
            if month_num and month_num >= 1 and month_num <= 12 then
                end_month = month_num
                break
            end
        end
    end
    if not end_month and type(today) == "table" then
        local month_num = tonumber(today.month)
        if month_num and month_num >= 1 and month_num <= 12 then end_month = month_num end
    end
    if not end_month then return {} end

    local span_weeks = math.max(math.floor(tonumber(weeks) or Ui.tokens.page_heat_weeks), 1)
    local ticks = math.min(6, math.max(2, math.floor(span_weeks / 8)))
    local labels = {}
    for step = ticks - 1, 0, -1 do
        local index = ((end_month - 1 - step * 2) % 12) + 1
        labels[#labels + 1] = month_names[index]
    end
    return labels
end

--- Builds the single-page reading-statistics model.
-- @tparam table stats normalized stats from `lighthouse_stats`
-- @tparam table sessions normalized sessions (the currently-reading shelf)
-- @param now current unix seconds
-- @tparam table[opt] options { labels, weeks, year, today, average_daily_minutes }
-- @treturn table page model
function Views.statsModel(stats, sessions, now, options)
    options = options or {}
    local text = Views.labels(options.labels)
    stats = type(stats) == "table" and stats or {}
    local today = type(options.today) == "table" and options.today or nil

    local blocks = {}

    local hero = Views.heroCells(stats, text)
    if #hero > 0 then blocks[#blocks + 1] = { kind = "hero", cells = hero } end

    local bands = {}
    local library = Views.libraryBand(stats, text)
    if library then bands[#bands + 1] = library end
    local year = Views.yearBand(stats, text, options.year)
    if year then bands[#bands + 1] = year end
    if #bands > 0 then blocks[#blocks + 1] = { kind = "band", columns = bands } end

    local reading_rows = {}
    local active = type(sessions) == "table" and sessions or {}
    local limit = math.max(math.floor(tonumber(options.reading_max) or 3), 0)
    for session_index = 1, #active do
        if #reading_rows >= limit then break end
        local row = Views.readingRow(active[session_index], now, text)
        if row then reading_rows[#reading_rows + 1] = row end
    end
    if #reading_rows > 0 then
        local heading = { left = text.currently_reading }
        local count = Ui.formatThousands(stats.activeCount or #active)
        if count then
            heading.right = count .. " " .. text.books_upper
        end
        blocks[#blocks + 1] = { kind = "section", heading = heading, rows = reading_rows }
    end

    local heatmap_days = type(stats.heatmap) == "table" and stats.heatmap or nil
    if heatmap_days and #heatmap_days > 0 then
        blocks[#blocks + 1] = {
            kind = "heatmap",
            heading = { left = text.activity, right = text.last_52_weeks },
            columns = Ui.heatmapColumns(heatmap_days, options.weeks),
            months = heatmapMonths(heatmap_days, today, options.weeks, text),
            legend = { less = text.heat_less, more = text.heat_more },
        }
    end

    local session_rows = {}
    local recent = type(stats.recentSessions) == "table" and stats.recentSessions or {}
    local session_limit = math.max(math.floor(tonumber(options.session_max) or 3), 0)
    for session_index = 1, #recent do
        if #session_rows >= session_limit then break end
        local row = Views.sessionRow(recent[session_index], today, text)
        if row then session_rows[#session_rows + 1] = row end
    end
    if #session_rows > 0 then
        blocks[#blocks + 1] = {
            kind = "section",
            row_kind = "session",
            heading = { left = text.recent_sessions, right = string.format(text.last_n, #session_rows) },
            rows = session_rows,
        }
    end

    local footer = { left = "LightHouse", right = text.detail_on_web }
    local average = Status.num(options.average_daily_minutes)
    if average and average > 0 then
        -- Minutes, not "1h 8m": an average day is read as a minute figure, and
        -- that is how the accepted design prints it.
        footer.right = string.format(text.average_day, math.floor(average + 0.5))
            .. Ui.GLYPH.separator
            .. text.detail_on_web
    end

    return {
        title = text.reading_stats,
        switch = nil,
        subline = nil,
        blocks = blocks,
        footer = footer,
    }
end

-- ----------------------------------------------------------------------------
-- Library - Books / Authors / Series
-- ----------------------------------------------------------------------------

--- One series row: name, author and counts, progress over the read fraction
-- or compact active in-progress volume status (`#N · XX%` or `Reading · XX%`).
-- @tparam table group { name, author, books, read, coverId, activeBookId, activeIndex, activePercent }
-- @tparam table text labels
-- @treturn table row model
function Views.seriesRow(group, text)
    local labels = text or Views.LABELS
    group = type(group) == "table" and group or {}
    local books = Status.num(group.books) or 0
    local read = Status.num(group.read) or 0
    local title = Status.str(group.name)
    if title == "" then title = Status.str(group.author) end
    if title == "" then title = "—" end

    local active_pct = Status.num(group.activePercent) or Status.num(group.active_percent)
    if active_pct then
        active_pct = Status.clampPercentage(active_pct)
        if active_pct <= 0 or active_pct >= 0.99 then active_pct = nil end
    end
    local active_idx = Status.num(group.activeIndex) or Status.num(group.active_index)
    if active_idx and active_idx <= 0 then active_idx = nil end

    local active_tag = nil
    if active_pct then
        local pct_text = string.format("%d%%", math.floor(active_pct * 100 + 0.5))
        if active_idx then
            active_tag = string.format("#%g · %s", active_idx, pct_text)
        else
            active_tag = string.format("%s · %s", labels.reading, pct_text)
        end
    end

    local value, ratio, value_sub
    if books > 0 and read >= books then
        value = labels.done
        ratio = 1
    elseif read <= 0 then
        if active_pct then
            value = active_tag
            value_sub = string.format(labels.read_of_books,
                Ui.formatThousands(read) or "0", Ui.formatThousands(books) or "0")
            ratio = active_pct
        else
            value = "—"
            value_sub = labels.not_started
        end
    else
        value = string.format("%d%%", math.floor(read / books * 100 + 0.5))
        ratio = read / books
    end
    if value_sub == nil then
        value_sub = string.format(labels.read_of_books,
            Ui.formatThousands(read) or "0", Ui.formatThousands(books) or "0")
    end

    local secondary_parts = {
        Status.str(group.author),
        string.format(labels.books_count, Ui.formatThousands(books) or "0"),
        string.format(labels.read_count, Ui.formatThousands(read) or "0"),
    }
    if read > 0 and not (books > 0 and read >= books) and active_tag then
        secondary_parts[#secondary_parts + 1] = active_tag
    end

    return {
        kind = "reading",
        title = title,
        secondary = Ui.join(secondary_parts),
        value = value,
        value_sub = value_sub,
        ratio = ratio,
        cover_id = Status.num(group.coverId),
        action = { kind = "series", name = Status.str(group.name) },
    }
end

--- One author row: name, how many books and how many read, progress.
-- @tparam table group { name, books, read }
-- @tparam table text labels
-- @treturn table row model
function Views.authorRow(group, text)
    local labels = text or Views.LABELS
    group = type(group) == "table" and group or {}
    local books = Status.num(group.books) or 0
    local read = Status.num(group.read) or 0
    local title = Status.str(group.name)
    if title == "" then title = "—" end

    local value, ratio, value_sub
    if books > 0 and read >= books then
        value = labels.done
        ratio = 1
    elseif read <= 0 then
        value = "—"
        value_sub = labels.not_started
    else
        value = string.format("%d%%", math.floor(read / books * 100 + 0.5))
        ratio = read / books
    end
    if value_sub == nil then
        value_sub = string.format(labels.read_of_books,
            Ui.formatThousands(read) or "0", Ui.formatThousands(books) or "0")
    end

    return {
        kind = "reading",
        title = title,
        secondary = Ui.join({
            string.format(labels.books_count, Ui.formatThousands(books) or "0"),
            string.format(labels.read_count, Ui.formatThousands(read) or "0"),
        }),
        value = value,
        value_sub = value_sub,
        ratio = ratio,
        cover_id = Status.num(group.coverId),
        action = { kind = "author", name = Status.str(group.name) },
    }
end

--- One book row: cover, title, author and series, progress and rating.
--
-- A library row is a long-press target as well as a tap target: tapping opens
-- the book, holding it opens the quick-action sheet for that same book. The
-- long-press used to do exactly what the tap did, so the reader who had been
-- told "Long-press any book to add it" (see `main.lua`) held a row and watched
-- it open instead of queueing.
-- @tparam table entry OPDS entry already merged with reading progress
-- @tparam table text labels
-- @tparam[opt] table[opt] options { queued = boolean }
-- @treturn table row model
function Views.bookRow(entry, text, options)
    local labels = text or Views.LABELS
    options = options or {}
    entry = type(entry) == "table" and entry or {}
    local title = Ui.rowTitle(entry.title)
    if title == "" then title = labels.untitled end
    local value, ratio = Views.progressValue(entry.status, labels)
    local on_device = entry.on_device == true or type(entry.local_record) == "table"
    local secondary = Views.bookSecondary(entry)
    if on_device then
        secondary = Ui.join({ secondary, Ui.GLYPH.local_dot .. " " .. labels.on_device })
    end
    local rating = Status.num(entry.rating)
    local value_sub = (rating and rating > 0) and Status.ratingStars(rating) or nil
    -- A queued volume says so on the row itself. In the list a reader could see
    -- "Download Later" add a title and then had no way to tell, page by page,
    -- which titles were already waiting - the count lived in the overflow menu.
    if options.queued == true then
        value_sub = Ui.join({ labels.in_queue, value_sub })
    end
    return {
        kind = "reading",
        title = title,
        secondary = secondary,
        value = value,
        value_sub = value_sub,
        ratio = ratio,
        on_device = on_device,
        cover_id = Status.num(entry.book_id),
        action = { kind = "book", entry = entry },
        hold_action = { kind = "book_actions", entry = entry },
    }
end

--- Resolves the display label for an OPDS sort key.
-- @string[opt] sort_key "added" | "title" | "author" | "series"
-- @tparam table text labels
-- @treturn string
local function sortLabel(sort_key, text)
    if sort_key == "added" then return text.sort_newest end
    if sort_key == "author" then return text.sort_author end
    if sort_key == "series" then return text.sort_series end
    return text.sort_title
end

--- Builds the library page model for one grouping.
--
-- @tparam string mode "books" | "authors" | "series"
-- @tparam table context {
--     entries = catalog entries (books mode, already paged),
--     groups = grouping rows (authors/series mode, all of them),
--     query = current search text,
--     title = contextual header title when filtered,
--     sort = "added" | "title" | "author" | "series",
--     filter = "" | "unread",
--     totals = { books, authors, series },
--     page = 1-based page number,
--     page_size = rows per page,
--     has_next = whether the catalog has another page (books mode),
--   }
-- @tparam table[opt] options { labels }
-- @treturn table page model
function Views.libraryModel(mode, context, options)
    options = options or {}
    local text = Views.labels(options.labels)
    context = type(context) == "table" and context or {}
    if mode ~= "authors" and mode ~= "series" then mode = "books" end

    local page = math.max(math.floor(tonumber(context.page) or 1), 1)
    local page_size = math.max(math.floor(tonumber(context.page_size) or 1), 1)
    local totals = type(context.totals) == "table" and context.totals or {}
    local query = Status.str(context.query)
    local filter_key = Status.str(context.filter)
    local sort_key = Status.str(context.sort)

    local rows = {}
    local pages = 1

    if mode == "books" then
        local entries = type(context.entries) == "table" and context.entries or {}
        -- The queue is a set of entry keys, not a flag on the row: the catalog
        -- entry and the queued copy are different tables for the same volume.
        local queued_keys = type(context.queued_keys) == "table" and context.queued_keys or nil
        for entry_index = 1, #entries do
            local entry = entries[entry_index]
            local queued = false
            if queued_keys then
                local key = Queue.entryKey(entry)
                if key and queued_keys[key] then queued = true end
            end
            rows[#rows + 1] = Views.bookRow(entry, text, { queued = queued })
        end
        -- The catalog pages itself: one more page exists exactly when the feed
        -- said so. When the feed also reports how many books matched, the footer
        -- can name the real page count instead of a rolling window that always
        -- claims the reader is on the last page.
        local total = Status.num(totals.books)
        if total and total > 0 then
            pages = math.max(math.ceil(total / page_size), page)
        else
            pages = context.has_next and (page + 1) or page
        end
    else
        local groups = type(context.groups) == "table" and context.groups or {}
        pages = math.max(math.ceil(#groups / page_size), 1)
        -- A refresh can leave the reader on a page that no longer exists; the
        -- last page is what there is to draw, and the footer says so.
        if page > pages then page = pages end
        local first = (page - 1) * page_size + 1
        local drawn = 0
        for group_index = first, #groups do
            if drawn >= page_size then break end
            local group = groups[group_index]
            if type(group) == "table" and Status.str(group.name) ~= "" then
                rows[#rows + 1] = mode == "series"
                    and Views.seriesRow(group, text)
                    or Views.authorRow(group, text)
                drawn = drawn + 1
            end
        end
        if #groups == 0 then
            rows[#rows + 1] = {
                kind = "plain",
                title = mode == "series" and text.no_series or text.no_authors,
                bold = false,
            }
        end
    end

    -- Sub-line: shelf summary (with Clear when filtered) and interactive sort/jump.
    local subline = {}
    if mode == "series" then
        subline.left = Ui.join({
            string.format(text.series_count, Ui.formatThousands(totals.series) or "0"),
            string.format(text.books_count, Ui.formatThousands(totals.books) or "0"),
        })
        subline.right = text.jump_az .. " " .. Ui.GLYPH.dropdown
        subline.right_action = { kind = "jump_letter" }
    elseif mode == "authors" then
        subline.left = Ui.join({
            string.format(text.author_count, Ui.formatThousands(totals.authors) or "0"),
            string.format(text.books_count, Ui.formatThousands(totals.books) or "0"),
        })
        subline.right = text.jump_az .. " " .. Ui.GLYPH.dropdown
        subline.right_action = { kind = "jump_letter" }
    else
        local count_text = totals.books
            and string.format(text.books_count, Ui.formatThousands(totals.books))
            or nil
        if filter_key == "unread" then
            subline.left = Ui.join({ count_text, text.filter_unread })
        elseif filter_key == "on_device" then
            subline.left = Ui.join({ count_text, text.filter_on_device })
        elseif count_text then
            subline.left = count_text
        elseif query ~= "" then
            subline.left = query
        end
        if query ~= "" then
            subline.clear = {
                label = Ui.GLYPH.clear .. " " .. text.clear_filter,
                action = { kind = "clear_query" },
            }
        end
        local active_sort = sortLabel(sort_key, text)
        local filter_badge = filter_key == "unread" and text.filter_unread
            or (filter_key == "on_device" and text.filter_on_device or nil)
        local right_label = filter_badge
            and Ui.join({ active_sort, filter_badge })
            or active_sort
        subline.right = right_label .. " " .. Ui.GLYPH.dropdown
        subline.right_action = { kind = "sort_filter" }
    end

    -- Filtered views hide the grouping switch and show the active filter/query
    -- as the header title so the reader always knows where they are.
    local title = text.library
    local switch = nil
    if query ~= "" then
        local context_title = Status.str(context.title)
        title = context_title ~= "" and context_title or query
    else
        switch = {}
        local segments = Ui.switchSegments(mode)
        local label_for = { books = text.books, authors = text.authors, series = text.series }
        for segment_index = 1, #segments do
            local segment = segments[segment_index]
            switch[#switch + 1] = {
                key = segment.key,
                label = label_for[segment.key] or segment.label,
                active = segment.active,
            }
        end
    end

    -- The footer's right-hand summary names what the list actually IS. With the
    -- pager present the renderer draws this beside the page number; before, that
    -- string was built and then dropped on every paged screen.
    local right_summary = mode == "series" and text.grouped_by_series
        or (mode == "authors" and text.grouped_by_author or text.all_books)
    local footer = {
        left = string.format(text.page, page, pages),
        right = right_summary,
        prev = Ui.GLYPH.back .. " " .. text.prev_page,
        center = string.format(text.page_compact, page, pages),
        next = text.next_page_short .. " " .. Ui.GLYPH.chevron,
    }

    local header_actions = { search = true, search_label = text.search_short }
    local queue_count = Status.num(context.queue_count)
    if queue_count and queue_count > 0 then
        header_actions.queue = {
            label = "Q:" .. tostring(math.floor(queue_count)),
            action = { kind = "open_queue" },
        }
    end
    local series_name = Status.str(context.series_name)
    if mode == "books" and series_name ~= "" then
        header_actions.search = false
        header_actions.extra = {
            label = text.next_unread,
            action = { kind = "download_next_unread", series = series_name },
        }
    end

    return {
        title = title,
        header_actions = header_actions,
        switch = switch,
        subline = subline,
        blocks = { { kind = "list", rows = rows } },
        footer = footer,
        pager = {
            page = page,
            pages = pages,
            has_prev = page > 1,
            has_next = page < pages,
        },
    }
end

-- ----------------------------------------------------------------------------
-- Book Detail Card, Currently Reading shelf, and Highlights reader
-- ----------------------------------------------------------------------------

--- Shared 3-zone pager footer for multi-page views.
-- @number page
-- @number pages
-- @string right_summary
-- @tparam table text
-- @treturn table footer, pager
local function pagerFooter(page, pages, right_summary, text)
    local footer = {
        left = string.format(text.page, page, pages),
        right = right_summary or "",
        prev = Ui.GLYPH.back .. " " .. text.prev_page,
        center = string.format(text.page_compact, page, pages),
        next = text.next_page_short .. " " .. Ui.GLYPH.chevron,
    }
    local pager = {
        page = page,
        pages = pages,
        has_prev = page > 1,
        has_next = page < pages,
    }
    return footer, pager
end

--- Builds the full-screen "every screen, one tap away" page behind the ⋮.
--
-- The overflow used to be a stock ButtonDialog: up to seven buttons on one row,
-- each about as wide as five characters on a 600 px panel, no separator between
-- navigation and current-screen actions, a title that always said "LightHouse
-- library" whatever screen the reader was on, and a `Close` button with an empty
-- callback. This model is the same offer as a native page: one row per action,
-- a full-width tap target each, sectioned so navigation, this screen's actions
-- and settings never share a row, and a title naming the screen the reader was
-- actually looking at.
-- @tparam table[opt] context { title, groups = { { heading, note, rows } } }
-- @tparam table[opt] options { labels, footer_left, footer_right }
-- @treturn table page model
function Views.overflowModel(context, options)
    options = options or {}
    local text = Views.labels(options.labels)
    context = type(context) == "table" and context or {}
    local groups = type(context.groups) == "table" and context.groups or {}

    local flat = {}
    for group_index = 1, #groups do
        local group = groups[group_index]
        if type(group) == "table" then
            local heading_left = Status.str(group.heading)
            local heading_right = Status.str(group.note)
            local group_rows = type(group.rows) == "table" and group.rows or {}
            for row_index = 1, #group_rows do
                local row = group_rows[row_index]
                if type(row) == "table" then
                    local title = Status.str(row.title)
                    if title ~= "" then
                        local secondary = Status.str(row.secondary)
                        flat[#flat + 1] = {
                            heading_left = heading_left,
                            heading_right = heading_right,
                            row = {
                                kind = "plain",
                                title = title,
                                secondary = secondary ~= "" and secondary or nil,
                                value = Status.str(row.value),
                                value_sub = Status.str(row.value_sub),
                                bold = row.bold ~= false,
                                action = type(row.action) == "table" and row.action or nil,
                            },
                        }
                    end
                end
            end
        end
    end

    local page_size = tonumber(options.page_size)
    local page = math.max(math.floor(tonumber(options.page) or 1), 1)
    local pages = 1
    local first, last = 1, #flat
    if page_size and page_size >= 1 and #flat > 0 then
        page_size = math.floor(page_size)
        pages = math.max(math.ceil(#flat / page_size), 1)
        if page > pages then page = pages end
        first = (page - 1) * page_size + 1
        last = math.min(page * page_size, #flat)
    end

    local blocks = {}
    local current_heading = nil
    local current_block = nil
    for idx = first, last do
        local item = flat[idx]
        if item.heading_left ~= current_heading or current_block == nil then
            current_heading = item.heading_left
            current_block = {
                kind = "section",
                heading = { left = item.heading_left, right = item.heading_right },
                row_kind = "plain",
                rows = {},
            }
            blocks[#blocks + 1] = current_block
        end
        current_block.rows[#current_block.rows + 1] = item.row
    end
    -- Nothing to offer is worth saying: a blank page under the ⋮ would read as
    -- a screen that failed to load.
    if #blocks == 0 then
        blocks[1] = { kind = "list", rows = { { kind = "plain", title = text.overflow_empty, bold = false } } }
    end

    local title = Status.str(context.title)
    if title == "" then title = text.library end

    local footer, pager
    if pages > 1 then
        footer, pager = pagerFooter(page, pages, text.menu_summary, text)
    else
        footer = {
            left = Status.str(options.footer_left),
            right = Status.str(options.footer_right),
        }
    end

    return {
        title = title,
        header_actions = {},
        switch = nil,
        subline = nil,
        blocks = blocks,
        footer = footer,
        pager = pager,
    }
end

--- Builds the single-screen Book Detail Card model.
-- @tparam table entry OPDS catalog entry or normalized reading session
-- @tparam table[opt] options { labels, local_path, body_lines, body_chars }
-- @treturn table page model
function Views.bookDetailModel(entry, options)
    options = options or {}
    local text = Views.labels(options.labels)
    entry = type(entry) == "table" and entry or {}

    local title = Ui.rowTitle(entry.title)
    if title == "" then title = text.untitled end
    local authors = Status.str(entry.authors)
    local author_label = authors ~= "" and authors or text.unknown_author
    local author_action = authors ~= "" and { kind = "filter_author", name = authors } or nil

    local series = Status.str(entry.series)
    local series_label = ""
    local series_action = nil
    if series ~= "" then
        local s_idx = Status.num(entry.series_index)
        series_label = s_idx and string.format("%s #%g", series, s_idx) or series
        series_action = { kind = "filter_series", name = series }
    end

    local rating = Status.num(entry.rating)
    local rating_stars = (rating and rating > 0) and Status.ratingStars(rating) or nil
    local rating_label = Status.ratingLabel(rating)

    local progress_status = type(entry.status) == "table" and entry.status or nil
    if progress_status == nil then
        local pct = Status.num(entry.percentage)
        if pct then
            progress_status = {
                percentage = pct,
                device = entry.device,
                timestamp = entry.timestamp,
                progress_source = entry.progress_source,
            }
        end
    end
    local progress_value, progress_ratio = Views.progressValue(progress_status, text)
    local progress_detail = Status.statusLabel(progress_status and { status = progress_status } or {})
    local is_local_progress = progress_status ~= nil and Status.str(progress_status.progress_source) == "device"
    local local_note = is_local_progress and text.local_progress_note or nil

    local local_path = Status.str(options.local_path)
    local on_device = local_path ~= ""
    local local_record = type(entry.local_record) == "table" and entry.local_record or nil
    local hl_count = local_record and (Status.num(local_record.annotation_count) or 0) or 0

    local raw_synopsis = Status.str(entry.summary)
    if raw_synopsis == "" then raw_synopsis = Status.str(entry.content) end
    local clean_synopsis = Ui.plainText(raw_synopsis)
    local body_lines = math.max(math.floor(tonumber(options.body_lines) or 8), 1)
    local body_chars = math.max(math.floor(tonumber(options.body_chars) or 44), 16)
    local wrapped = clean_synopsis ~= ""
        and Ui.wrapLines(clean_synopsis, body_chars, body_lines)
        or { lines = { text.no_synopsis }, truncated = false }

    local buttons = {}
    if on_device then
        buttons[#buttons + 1] = {
            label = text.open_book,
            action = { kind = "open_book", path = local_path, entry = entry },
            primary = true,
        }
        if entry.download_href ~= nil then
            buttons[#buttons + 1] = {
                label = text.download_again,
                action = { kind = "download", entry = entry },
            }
        end
    elseif entry.download_href ~= nil then
        buttons[#buttons + 1] = {
            label = text.download_epub,
            action = { kind = "download", entry = entry },
            primary = true,
        }
        buttons[#buttons + 1] = {
            label = options.queued == true and text.remove_from_queue or text.add_to_queue,
            action = { kind = "toggle_queue", entry = entry },
        }
    elseif Status.str(entry.book_path) ~= "" then
        buttons[#buttons + 1] = {
            label = text.book_missing,
            disabled = true,
        }
    else
        buttons[#buttons + 1] = {
            label = text.no_epub,
            disabled = true,
        }
    end
    if hl_count > 0 then
        buttons[#buttons + 1] = {
            label = string.format(text.highlights_count, Ui.formatThousands(hl_count) or tostring(hl_count)),
            action = { kind = "book_highlights", record = local_record },
        }
    end
    if clean_synopsis ~= "" then
        buttons[#buttons + 1] = {
            label = text.full_synopsis,
            action = { kind = "synopsis", entry = entry },
        }
    end

    local tags = {}
    if type(entry.tags) == "table" then
        for tag_index = 1, #entry.tags do
            local tag_name = Status.str(entry.tags[tag_index])
            if tag_name ~= "" then tags[#tags + 1] = tag_name end
        end
    end
    local tags_line = #tags > 0 and string.format(text.tags_label, table.concat(tags, ", ")) or nil
    local device = progress_status and Status.str(progress_status.device) or ""
    local device_line = device ~= "" and string.format(text.last_device, device) or nil

    local hero_block = {
        kind = "book_hero",
        cover_id = Status.num(entry.book_id),
        title = title,
        author = author_label,
        author_action = author_action,
        series = series_label,
        series_action = series_action,
        rating_stars = rating_stars,
        rating_label = rating_label,
        progress_value = progress_value,
        progress_ratio = progress_ratio,
        progress_detail = progress_detail,
        on_device = on_device,
        on_device_label = on_device and (Ui.GLYPH.local_dot .. " " .. text.on_device) or nil,
        local_note = local_note,
    }
    local action_block = {
        kind = "action_bar",
        buttons = buttons,
    }
    local body_block = {
        kind = "text_body",
        heading = {
            left = text.synopsis,
            right = wrapped.truncated and text.full_synopsis or nil,
        },
        lines = wrapped.lines,
        truncated = wrapped.truncated,
        muted = clean_synopsis == "",
        tags = tags_line,
        meta = device_line,
        action = wrapped.truncated and { kind = "synopsis", entry = entry } or nil,
    }

    local published = Status.str(entry.published)
    local footer_left = published ~= "" and published:sub(1, 10) or author_label
    local footer_right = on_device and (Ui.GLYPH.local_dot .. " " .. text.on_device) or text.library

    local header_actions = {}
    local queue_count = Status.num(options.queue_count)
    if queue_count and queue_count > 0 then
        header_actions.queue = {
            label = "Q:" .. tostring(math.floor(queue_count)),
            action = { kind = "open_queue" },
        }
    end

    return {
        title = title,
        header_actions = header_actions,
        switch = nil,
        subline = nil,
        blocks = { hero_block, action_block, body_block },
        footer = {
            left = footer_left,
            right = footer_right,
        },
    }
end

--- Builds the full-screen Currently Reading page model.
-- @tparam table sessions merged reading shelf from `mergeReadingShelf`
-- @param now current unix seconds
-- @tparam table[opt] options { labels, page, page_size, degraded, offline }
-- @treturn table page model
function Views.readingShelfModel(sessions, now, options)
    options = options or {}
    local text = Views.labels(options.labels)
    sessions = type(sessions) == "table" and sessions or {}

    local page_size = math.max(math.floor(tonumber(options.page_size) or 7), 1)
    local pages = math.max(math.ceil(#sessions / page_size), 1)
    local page = math.max(math.min(math.floor(tonumber(options.page) or 1), pages), 1)

    local rows = {}
    local first = (page - 1) * page_size + 1
    local last = math.min(page * page_size, #sessions)
    for idx = first, last do
        local session = sessions[idx]
        if type(session) == "table" then
            local title = Ui.rowTitle(session.title)
            if title == "" then title = Ui.rowTitle(session.filename) end
            if title == "" then title = text.untitled end
            local authors = Status.str(session.authors)
            if authors == "" then authors = text.unknown_author end
            local when = Ui.relativeWhen(Status.num(session.timestamp), now, text)
            local device = Status.str(session.device)
            local local_path = Status.str(session.local_path)
            if local_path == "" then local_path = Status.str(session.book_path) end
            local has_local = session.has_local_file == true and local_path ~= ""
            local book_id = Status.num(session.book_id)
            local status_tag = has_local and (Ui.GLYPH.local_dot .. " " .. text.on_device)
                or (Status.str(session.book_path) ~= "" and text.file_missing_short or device)
            local pct = Status.num(session.percentage) or 0
            local val = pct >= 0.99 and Ui.GLYPH.done or string.format("%d%%", math.floor(pct * 100 + 0.5))
            local action_hint = has_local and (text.open_short .. " " .. Ui.GLYPH.chevron)
                or (book_id and text.details_short or text.rescan)
            local row_action = has_local
                and { kind = "open_book", path = local_path, entry = session }
                or { kind = "book", entry = session }

            rows[#rows + 1] = {
                kind = "reading",
                title = title,
                secondary = Ui.join({ authors, when, status_tag }),
                value = val,
                value_sub = action_hint,
                ratio = pct,
                on_device = has_local,
                cover_id = book_id,
                action = row_action,
                hold_action = { kind = "reading_actions", entry = session, local_path = has_local and local_path or nil },
            }
        end
    end

    local subline_left = options.degraded
        and text.device_only_notice
        or string.format(text.in_progress_count, Ui.formatThousands(#sessions) or tostring(#sessions))
    local subline_right = options.offline and text.offline or text.newest_first
    local footer, pager = pagerFooter(page, pages, text.reading_shelf, text)

    return {
        title = text.reading_shelf,
        header_actions = {},
        switch = nil,
        subline = { left = subline_left, right = subline_right },
        blocks = { { kind = "list", rows = rows } },
        footer = footer,
        pager = pager,
    }
end

--- Builds the full-screen Highlights index (grouped by book, newest first).
-- @tparam table groups result of `Sidecar.highlightGroups`
-- @tparam table[opt] options { labels, page, page_size }
-- @treturn table page model
function Views.highlightsIndexModel(groups, options)
    options = options or {}
    local text = Views.labels(options.labels)
    groups = type(groups) == "table" and groups or {}

    local total_hl = 0
    for idx = 1, #groups do
        local g = groups[idx]
        total_hl = total_hl + (Status.num(g and g.annotation_count) or #(g and g.annotations or {}))
    end

    local page_size = math.max(math.floor(tonumber(options.page_size) or 8), 1)
    local pages = math.max(math.ceil(#groups / page_size), 1)
    local page = math.max(math.min(math.floor(tonumber(options.page) or 1), pages), 1)

    local rows = {}
    local first = (page - 1) * page_size + 1
    local last = math.min(page * page_size, #groups)
    for idx = first, last do
        local group = groups[idx]
        if type(group) == "table" then
            local title = Ui.rowTitle(group.title)
            if title == "" then title = text.untitled end
            local authors = Status.str(group.authors)
            if authors == "" then authors = text.unknown_author end
            local first_ann = type(group.annotations) == "table" and group.annotations[1] or nil
            local raw_quote = first_ann and (Status.str(first_ann.text) ~= "" and Status.str(first_ann.text) or Status.str(first_ann.note)) or ""
            local snippet = raw_quote ~= "" and Ui.ellipsize(Ui.plainText(raw_quote), 44) or nil
            local count = Status.num(group.annotation_count) or #(group.annotations or {})
            local count_str = Ui.formatThousands(count) or tostring(count)
            rows[#rows + 1] = {
                kind = "plain",
                title = title,
                secondary = Ui.join({ authors, snippet }),
                value = count_str,
                value_sub = Ui.GLYPH.chevron,
                action = { kind = "highlight_book", group = group },
            }
        end
    end

    local hl_summary = total_hl == 1
        and text.highlights_singular
        or string.format(text.highlights_plural, Ui.formatThousands(total_hl) or tostring(total_hl))
    local subline = {
        left = Ui.join({
            string.format(text.books_count, Ui.formatThousands(#groups) or tostring(#groups)),
            hl_summary,
        }),
        right = text.newest_first,
    }
    local footer, pager = pagerFooter(page, pages, text.highlights, text)

    return {
        title = text.highlights,
        header_actions = {},
        switch = nil,
        subline = subline,
        blocks = { { kind = "list", rows = rows } },
        footer = footer,
        pager = pager,
    }
end

--- Builds the multi-line quote reader screen for a single book's highlights.
-- @tparam table group one entry from `Sidecar.highlightGroups`
-- @tparam table[opt] options { labels, page, page_size, quote_lines, quote_chars, book_exists }
-- @treturn table page model
function Views.bookHighlightsModel(group, options)
    options = options or {}
    local text = Views.labels(options.labels)
    group = type(group) == "table" and group or {}
    local annotations = type(group.annotations) == "table" and group.annotations or {}

    local title = Ui.rowTitle(group.title)
    if title == "" then title = text.untitled end
    local page_size = math.max(math.floor(tonumber(options.page_size) or 4), 1)
    local pages = math.max(math.ceil(#annotations / page_size), 1)
    local page = math.max(math.min(math.floor(tonumber(options.page) or 1), pages), 1)
    local quote_lines = math.max(math.floor(tonumber(options.quote_lines) or 3), 1)
    local quote_chars = math.max(math.floor(tonumber(options.quote_chars) or 42), 18)

    local rows = {}
    local first = (page - 1) * page_size + 1
    local last = math.min(page * page_size, #annotations)
    for idx = first, last do
        local ann = annotations[idx]
        if type(ann) == "table" then
            local raw_text = Status.str(ann.text)
            if raw_text == "" then raw_text = Status.str(ann.note) end
            local wrapped = Ui.wrapLines(raw_text, quote_chars, quote_lines)
            local lines = #wrapped.lines > 0 and wrapped.lines or { text.untitled }
            local raw_note = Status.str(ann.note)
            local note = nil
            if raw_note ~= "" and raw_note ~= Status.str(ann.text) then
                note = string.format(text.note_prefix, Ui.ellipsize(Ui.plainText(raw_note), quote_chars))
            end
            local pageno = Status.num(ann.pageno) or Status.num(ann.page)
            local meta_left = Ui.join({ Status.str(ann.chapter), Status.str(ann.datetime) })
            local meta_right = (pageno and pageno >= 1)
                and string.format(text.page_short, tostring(math.floor(pageno)))
                or ""
            rows[#rows + 1] = {
                kind = "quote",
                lines = lines,
                note = note,
                meta_left = meta_left,
                meta_right = meta_right,
                action = { kind = "highlight", group = group, annotation = ann },
            }
        end
    end

    local total_count = #annotations
    local left_label = total_count == 1
        and text.highlights_singular
        or string.format(text.highlights_plural, Ui.formatThousands(total_count) or tostring(total_count))
    local right_label = options.book_exists ~= false
        and (Ui.GLYPH.local_dot .. " " .. text.on_device)
        or text.file_missing_short
    local footer, pager = pagerFooter(page, pages, text.highlights, text)

    return {
        title = title,
        header_actions = {},
        switch = nil,
        subline = { left = left_label, right = right_label },
        blocks = { { kind = "quote_list", rows = rows } },
        footer = footer,
        pager = pager,
    }
end

--- Formats a byte count into a short human-readable size ("2.0 GB", "142 MB").
-- @number bytes non-negative byte count
-- @treturn string formatted label
function Views.formatBytes(bytes)
    local value = math.max(Status.num(bytes) or 0, 0)
    local gb = 1024 * 1024 * 1024
    local mb = 1024 * 1024
    local kb = 1024
    if value >= gb then
        return string.format("%.1f GB", value / gb)
    elseif value >= mb then
        local m = value / mb
        if m >= 10 then
            return string.format("%.0f MB", m)
        end
        return string.format("%.1f MB", m)
    elseif value >= kb then
        return string.format("%.0f KB", value / kb)
    end
    return string.format("%.0f B", value)
end

--- Builds the full-screen Device Storage & Finished-Book Cleaner model.
-- @tparam table[opt] storage_info { total_bytes, free_bytes, used_bytes, used_pct }
-- @tparam table[opt] finished_books array of finished local records with `size_bytes`
-- @tparam table[opt] options { labels, page, page_size }
-- @treturn table page model
function Views.storageModel(storage_info, finished_books, options)
    options = options or {}
    local text = Views.labels(options.labels)
    storage_info = type(storage_info) == "table" and storage_info or {}

    local sorted = {}
    if type(finished_books) == "table" then
        for idx = 1, #finished_books do
            local book = finished_books[idx]
            if type(book) == "table" then sorted[#sorted + 1] = book end
        end
    end
    table.sort(sorted, function(a, b)
        local sa = Status.num(a.size_bytes) or 0
        local sb = Status.num(b.size_bytes) or 0
        if sa ~= sb then return sa > sb end
        return Status.str(a.title) < Status.str(b.title)
    end)

    local reclaimable = 0
    for idx = 1, #sorted do
        reclaimable = reclaimable + math.max(Status.num(sorted[idx].size_bytes) or 0, 0)
    end

    local page_size = math.max(math.floor(tonumber(options.page_size) or 8), 1)
    local pages = math.max(math.ceil(#sorted / page_size), 1)
    local page = math.max(math.min(math.floor(tonumber(options.page) or 1), pages), 1)

    local rows = {}
    local first = (page - 1) * page_size + 1
    local last = math.min(page * page_size, #sorted)
    for idx = first, last do
        local book = sorted[idx]
        local title = Ui.rowTitle(book.title)
        if title == "" then title = text.untitled end
        local authors = Status.str(book.authors)
        if authors == "" then authors = text.unknown_author end
        local size_str = Views.formatBytes(Status.num(book.size_bytes) or 0)
        rows[#rows + 1] = {
            kind = "plain",
            title = title,
            secondary = authors,
            value = size_str,
            value_sub = Ui.GLYPH.done .. " " .. text.remove_short .. " " .. Ui.GLYPH.chevron,
            action = { kind = "delete_local_book", item = book },
        }
    end

    local total_bytes = Status.num(storage_info.total_bytes) or 0
    local free_bytes = Status.num(storage_info.free_bytes) or 0
    local used_pct = Status.num(storage_info.used_pct)
    if not used_pct and total_bytes > 0 then
        used_pct = math.floor(((math.max(total_bytes - free_bytes, 0) / total_bytes) * 100) + 0.5)
    end
    used_pct = math.max(math.min(math.floor((used_pct or 0) + 0.5), 100), 0)

    local left_label = total_bytes > 0
        and string.format(text.storage_summary, Views.formatBytes(free_bytes), Views.formatBytes(total_bytes), used_pct)
        or Views.formatBytes(free_bytes)
    local right_label
    if #sorted == 0 then
        right_label = text.no_finished_local
    elseif #sorted == 1 then
        right_label = string.format(text.finished_reclaimable_singular, Views.formatBytes(reclaimable))
    else
        right_label = string.format(text.finished_reclaimable, Views.formatBytes(reclaimable), #sorted)
    end

    local footer, pager = pagerFooter(page, pages, text.device_storage, text)

    return {
        title = text.device_storage,
        header_actions = {},
        switch = nil,
        subline = { left = left_label, right = right_label },
        blocks = { { kind = "list", rows = rows } },
        footer = footer,
        pager = pager,
    }
end

--- Builds the native PageWidget Download Queue & Persistent Batch Failures screen.
-- @tparam table queued array of queued items from `Queue.list`
-- @tparam[opt] table failures array of failed items `{ label, code, book_id, url, filepath, key }`
-- @tparam[opt] table options { labels, page, page_size, body_chars }
-- @treturn table page model
function Views.queueModel(queued, failures, options)
    options = options or {}
    local text = Views.labels(options.labels)
    queued = type(queued) == "table" and queued or {}
    failures = type(failures) == "table" and failures or {}

    local title = #queued > 0
        and string.format(text.queue_title_count, Ui.formatThousands(#queued) or tostring(#queued))
        or text.queue_title

    if #queued == 0 and #failures == 0 then
        local body_chars = math.max(math.floor(tonumber(options.body_chars) or 42), 20)
        local wrapped = Ui.wrapLines(text.queue_empty_detail, body_chars, 5)
        return {
            title = title,
            header_actions = {},
            switch = nil,
            subline = { left = text.queue_empty },
            blocks = {
                {
                    kind = "text_body",
                    heading = { left = text.queue_empty },
                    lines = wrapped.lines,
                },
                {
                    kind = "action_bar",
                    buttons = {
                        { label = text.browse_library, primary = true, action = { kind = "browse_library" } },
                    },
                },
            },
            footer = { left = text.back_label, right = text.queue_title },
        }
    end

    local buttons = {}
    if #queued > 0 then
        buttons[#buttons + 1] = {
            label = string.format(text.download_all, Ui.formatThousands(#queued) or tostring(#queued)),
            primary = true,
            action = { kind = "download_all_queue" },
        }
    end
    if #failures > 0 then
        buttons[#buttons + 1] = {
            label = string.format(text.retry_failed, Ui.formatThousands(#failures) or tostring(#failures)),
            primary = #queued == 0,
            action = { kind = "retry_batch_failures" },
        }
    end

    local page_size = math.max(math.floor(tonumber(options.page_size) or 6), 1)
    local pages = math.max(math.ceil(#queued / page_size), 1)
    local page = math.max(math.min(math.floor(tonumber(options.page) or 1), pages), 1)

    local blocks = {}
    if #buttons > 0 then
        blocks[#blocks + 1] = { kind = "action_bar", buttons = buttons }
    end

    local rows = {}
    if #queued > 0 then
        local first = (page - 1) * page_size + 1
        local last = math.min(page * page_size, #queued)
        for idx = first, last do
            local entry = queued[idx]
            if type(entry) == "table" then
                local row_title = Ui.rowTitle(entry.title)
                if row_title == "" then row_title = text.untitled end
                local secondary = Ui.secondaryLine{
                    authors = Status.str(entry.authors),
                    series = Status.str(entry.series),
                    series_index = Status.num(entry.series_index)
                        and string.format("%02d", math.floor(Status.num(entry.series_index) + 0.5))
                        or nil,
                    fallback = text.unknown_author,
                }
                rows[#rows + 1] = {
                    kind = "plain",
                    title = row_title,
                    secondary = secondary,
                    value = text.in_queue,
                    value_sub = text.remove_short .. " " .. Ui.GLYPH.chevron,
                    action = { kind = "queue_item_actions", entry = entry },
                    hold_action = { kind = "remove_queue_item", entry = entry },
                }
            end
        end
    end
    if #rows > 0 then
        blocks[#blocks + 1] = { kind = "list", rows = rows }
    end

    if #failures > 0 and page == 1 then
        local fail_rows = {}
        local cap = math.min(#failures, 3)
        for idx = 1, cap do
            local item = failures[idx]
            local label = Ui.rowTitle(item and item.label)
            if label == "" then label = text.untitled end
            local code = Status.str(item and item.code)
            fail_rows[#fail_rows + 1] = {
                kind = "plain",
                title = label,
                secondary = code ~= "" and code or nil,
                value = text.retry_short,
                action = { kind = "retry_batch_failures" },
            }
        end
        blocks[#blocks + 1] = {
            kind = "section",
            heading = {
                left = text.last_batch_failures,
                right = string.format("%d", #failures),
            },
            rows = fail_rows,
        }
    end

    local sub_left = #queued > 0
        and string.format(text.books_count, Ui.formatThousands(#queued) or tostring(#queued))
        or text.queue_empty
    local subline = {
        left = sub_left,
        right = #queued > 0 and text.clear_queue or nil,
        right_action = #queued > 0 and { kind = "clear_queue" } or nil,
    }
    local footer, pager = pagerFooter(page, pages, text.queue_title, text)

    return {
        title = title,
        header_actions = {},
        switch = nil,
        subline = subline,
        blocks = blocks,
        footer = footer,
        pager = pager,
    }
end

--- Builds the native PageWidget Discover & Filter page.
-- Combines quick filter chips, persisted sort chips, keyboard search trigger,
-- and 1-tap recent search rows without modal clutter.
-- @tparam table context { sort, filter, query, recent_searches }
-- @tparam[opt] table options { labels }
-- @treturn table page model
function Views.discoverModel(context, options)
    options = options or {}
    local text = Views.labels(options.labels)
    context = type(context) == "table" and context or {}
    local current_sort = Status.str(context.sort, "title")
    local current_filter = Status.str(context.filter)
    local current_query = Status.str(context.query)
    local recents = type(context.recent_searches) == "table" and context.recent_searches or {}

    local filter_chips = {
        {
            label = text.filter_all,
            active = current_filter == "" and current_query == "",
            action = { kind = "apply_discover", sort = current_sort, filter = "", query = "" },
        },
        {
            label = text.filter_unread,
            active = current_filter == "unread",
            action = { kind = "apply_discover", sort = current_sort, filter = current_filter == "unread" and "" or "unread" },
        },
        {
            label = text.filter_on_device,
            active = current_filter == "on_device",
            action = { kind = "apply_discover", sort = current_sort, filter = current_filter == "on_device" and "" or "on_device" },
        },
        {
            label = text.filter_burmese,
            active = current_query == "Burmese Literature",
            action = { kind = "apply_discover", sort = current_sort, filter = "", query = current_query == "Burmese Literature" and "" or "Burmese Literature", title = text.filter_burmese },
        },
    }

    local sort_chips = {
        { label = text.sort_newest, active = current_sort == "added", action = { kind = "apply_discover", sort = "added", filter = current_filter, persist_sort = true } },
        { label = text.sort_title, active = current_sort == "title", action = { kind = "apply_discover", sort = "title", filter = current_filter, persist_sort = true } },
        { label = text.sort_author, active = current_sort == "author", action = { kind = "apply_discover", sort = "author", filter = current_filter, persist_sort = true } },
        { label = text.sort_series, active = current_sort == "series", action = { kind = "apply_discover", sort = "series", filter = current_filter, persist_sort = true } },
    }

    local search_btn_label = current_query ~= ""
        and (text.search_short .. ": " .. Ui.ellipsize(current_query, 18))
        or text.type_search
    local blocks = {
        { kind = "chip_grid", heading = { left = text.quick_filters }, cols = 4, chips = filter_chips },
        { kind = "chip_grid", heading = { left = text.sort_order }, cols = 4, chips = sort_chips },
        {
            kind = "action_bar",
            buttons = {
                { label = search_btn_label, primary = true, action = { kind = "open_keyboard_search" } },
                { label = text.clear_filter, action = { kind = "clear_query" } },
            },
        },
    }

    if #recents > 0 then
        local recent_rows = {}
        local cap = math.min(#recents, 3)
        for idx = 1, cap do
            local q = Status.str(recents[idx])
            if q ~= "" then
                recent_rows[#recent_rows + 1] = {
                    kind = "plain",
                    title = q,
                    value = Ui.GLYPH.chevron,
                    action = { kind = "run_recent_search", query = q },
                }
            end
        end
        if #recent_rows > 0 then
            blocks[#blocks + 1] = {
                kind = "section",
                heading = { left = text.recent_searches },
                rows = recent_rows,
            }
        end
    end

    return {
        title = text.discover_title,
        header_actions = { search = true, search_label = text.type_search_short },
        switch = nil,
        subline = nil,
        blocks = blocks,
        footer = { left = text.back_label, right = text.library },
    }
end

--- Builds the native PageWidget Script-Aware Letter Jump screen (Latin A-Z + Myanmar).
-- @tparam table buckets array of `{ label = string, page = number }`
-- @tparam[opt] table options { labels }
-- @treturn table page model
function Views.letterJumpModel(buckets, options)
    options = options or {}
    local text = Views.labels(options.labels)
    buckets = type(buckets) == "table" and buckets or {}

    local latin, myanmar = {}, {}
    for idx = 1, #buckets do
        local b = buckets[idx]
        if type(b) == "table" and Status.str(b.label) ~= "" then
            local chip = {
                label = b.label,
                action = { kind = "jump_to_page", page = b.page },
            }
            local b1 = b.label:byte(1) or 0
            if b1 == 0xE1 then
                myanmar[#myanmar + 1] = chip
            else
                latin[#latin + 1] = chip
            end
        end
    end

    local blocks = {}
    if #latin > 0 then
        blocks[#blocks + 1] = {
            kind = "chip_grid",
            heading = { left = text.latin_letters },
            cols = 6,
            chips = latin,
        }
    end
    if #myanmar > 0 then
        blocks[#blocks + 1] = {
            kind = "chip_grid",
            heading = { left = text.myanmar_letters },
            cols = 6,
            chips = myanmar,
        }
    end

    return {
        title = text.jump_title,
        header_actions = {},
        switch = nil,
        subline = nil,
        blocks = blocks,
        footer = { left = text.back_label, right = text.library },
    }
end

--- Builds a unified PageWidget error or empty state card (replaces legacy `Menu`).
-- @tparam table spec { title, headline, detail, actions = { { text, callback, bold } } }
-- @tparam[opt] table options { labels, body_chars }
-- @treturn table page model
function Views.problemModel(spec, options)
    options = options or {}
    local text = Views.labels(options.labels)
    spec = type(spec) == "table" and spec or {}

    local headline = Status.str(spec.headline)
    local detail = Status.str(spec.detail)
    local body_chars = math.max(math.floor(tonumber(options.body_chars) or 44), 20)
    local lines = detail ~= "" and Ui.wrapLines(detail, body_chars, 8).lines or {}

    local buttons = {}
    local actions = type(spec.actions) == "table" and spec.actions or {}
    for idx = 1, math.min(#actions, 4) do
        local act = actions[idx]
        if type(act) == "table" and Status.str(act.text) ~= "" then
            buttons[#buttons + 1] = {
                label = Status.str(act.text),
                primary = act.bold == true or idx == 1,
                action = { kind = "problem_action", index = idx, callback = act.callback },
            }
        end
    end

    local blocks = {
        {
            kind = "text_body",
            heading = { left = headline },
            lines = lines,
        },
    }
    if #buttons > 0 then
        blocks[#blocks + 1] = { kind = "action_bar", buttons = buttons }
    end

    return {
        title = Status.str(spec.title, text.library),
        header_actions = {},
        switch = nil,
        subline = nil,
        blocks = blocks,
        footer = { left = text.back_label, right = text.library },
    }
end

--- Builds a native paged Full Synopsis reader model (replaces stock `TextViewer`).
-- @tparam table entry OPDS catalog entry
-- @tparam[opt] table options { labels, page, body_lines, body_chars }
-- @treturn table page model
function Views.synopsisModel(entry, options)
    options = options or {}
    local text = Views.labels(options.labels)
    entry = type(entry) == "table" and entry or {}

    local title = Ui.rowTitle(entry.title)
    if title == "" then title = text.untitled end
    local raw = Status.str(entry.summary)
    if raw == "" then raw = Status.str(entry.content) end
    local clean = Ui.plainText(raw)
    local body_chars = math.max(math.floor(tonumber(options.body_chars) or 44), 20)
    local lines_per_page = math.max(math.floor(tonumber(options.body_lines) or 18), 4)
    local wrapped = clean ~= "" and Ui.wrapLines(clean, body_chars, nil) or { lines = { text.no_synopsis } }
    local all_lines = #wrapped.lines > 0 and wrapped.lines or { text.no_synopsis }

    local pages = math.max(math.ceil(#all_lines / lines_per_page), 1)
    local page = math.max(math.min(math.floor(tonumber(options.page) or 1), pages), 1)
    local first = (page - 1) * lines_per_page + 1
    local last = math.min(page * lines_per_page, #all_lines)
    local page_lines = {}
    for idx = first, last do
        page_lines[#page_lines + 1] = all_lines[idx]
    end

    local authors = Status.str(entry.authors)
    local series = Status.str(entry.series)
    local sub_left = authors ~= "" and authors or text.unknown_author
    local sub_right = series ~= "" and series or text.full_synopsis_title
    local footer, pager = pagerFooter(page, pages, text.full_synopsis_title, text)

    return {
        title = title,
        header_actions = {},
        switch = nil,
        subline = { left = sub_left, right = sub_right },
        blocks = {
            {
                kind = "text_body",
                heading = { left = text.synopsis, right = string.format(text.page_compact, page, pages) },
                lines = page_lines,
            },
        },
        footer = footer,
        pager = pager,
    }
end

return Views
