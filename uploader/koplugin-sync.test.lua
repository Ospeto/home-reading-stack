
-- Standalone LuaJIT regression suite for the KOReader highlight sync contract.
-- Run from uploader/:  luajit koplugin-sync.test.lua
-- Uses the real Sync / Outbox / main.lua modules; settings, sidecar, network
-- and UI scheduler are mocked in memory. No device, server or live data.

local suite_source = debug.getinfo(1, "S").source:gsub("^@", "")
local suite_dir = suite_source:match("^(.*)[/\\]") or "."
arg = arg or {}
arg[1] = suite_dir .. "/koplugin-template"
local plugin_root = assert(arg[1], "plugin root argument required")
package.path = plugin_root .. "/?.lua;" .. package.path

-- ---------------------------------------------------------------- KOReader stubs
local shown = {}
local dirty = {}
local logs = {}
_G.__lighthouse_logs = logs
_G.__lighthouse_dirty = dirty

-- KOReader widgets are constructed with Widget:new{...} (colon call), so the
-- stub must accept (self, options) and hand the options table back with a tag.
local function stub_widget(kind)
  local widget = {}
  function widget:new(options)
    options = options or {}
    options.__kind = kind
    return options
  end
  return widget
end

package.preload["datastorage"] = function()
  return {
    getDataDir = function() return "/tmp/lighthouse-data" end,
    getSettingsDir = function() return "/tmp/lighthouse-settings" end,
  }
end
-- The plugin asks the device for the screen height and scale so one layout
-- rule serves every e-ink size; the stub reports a plain 600x800 screen.
package.preload["device"] = function()
  return {
    screen = {
      getWidth = function() return 600 end,
      getHeight = function() return 800 end,
      scaleBySize = function(_, size) return size end,
    },
  }
end
-- Cover slots are widgets; the plugin builds them only when covers are on and
-- a catalog row is drawn, so the stubs only need to accept the options table.
package.preload["ui/widget/imagewidget"] = function() return stub_widget("imagewidget") end
package.preload["ui/widget/container/framecontainer"] = function()
  local frame = {}
  function frame:new(options)
    options = options or {}
    options.__kind = "framecontainer"
    -- A frame draws its border and padding outside its child, so the size it
    -- reports - and the page height measured from it - has to include both.
    function options:getSize()
      local inner = self[1] and self[1]:getSize() or { w = 0, h = 0 }
      local inset = 2 * (tonumber(self.padding) or 0) + 2 * (tonumber(self.bordersize) or 0)
      return { w = (inner.w or 0) + inset, h = (inner.h or 0) + inset }
    end
    function options:paintTo() end
    function options:free() end
    return options
  end
  return frame
end
package.preload["ui/widget/container/centercontainer"] = function()
  local center = {}
  function center:new(options)
    options = options or {}
    options.__kind = "centercontainer"
    function options:getSize()
      if self.dimen then return self.dimen end
      local inner = self[1] and self[1]:getSize() or { w = 0, h = 0 }
      return { w = inner.w or 0, h = inner.h or 0 }
    end
    function options:paintTo() end
    function options:free() end
    return options
  end
  return center
end
-- A real TextWidget measures itself and paints; the page renderer asks every
-- child for its size, so the stub answers with a size instead of raising.
package.preload["ui/widget/textwidget"] = function()
  local text = {}
  function text:new(options)
    options = options or {}
    options.__kind = "textwidget"
    function options:getSize()
      local length = #tostring(self.text or "")
      return { w = length, h = 1 }
    end
    -- Deliberately unmeasurable: this stub keeps the pre-pixel behaviour the
    -- row-cap contract is written against. The harnesses that prove the
    -- measured path replace this module with one that reports real widths.
    function options:getWidth() return nil end
    function options:paintTo() end
    function options:free() end
    return options
  end
  function text.getTextWidth(value) return #tostring(value or "") end
  return text
end
package.preload["ui/font"] = function()
  return { getFace = function(_, name) return "face:" .. tostring(name) end }
end
-- main.lua reads the padding menu.lua subtracts from a row's content width,
-- so the stubs report the same tokens a 160-dpi device reports.
package.preload["ui/size"] = function()
  return {
    padding = { fullscreen = 10 },
    border = { window = 2 },
    span = { horizontal_default = 7, horizontal_small = 4 },
  }
end
package.preload["ui/geometry"] = function()
  local geom = {}
  function geom:new(options)
    options = options or {}
    options.__kind = "geom"
    return options
  end
  return geom
end
package.preload["ui/downloadmgr"] = function()
  local manager = {}
  function manager:new(options)
    options = options or {}
    setmetatable(options, { __index = manager })
    return options
  end
  function manager:chooseDir() end
  return manager
end
package.preload["ui/widget/infomessage"] = function() return stub_widget("infomessage") end
package.preload["ui/widget/inputdialog"] = function()
  local dialog = {}
  function dialog:new(options)
    options = options or {}
    options.__kind = "inputdialog"
    options.getInputText = function() return options.__text or "dune" end
    options.onShowKeyboard = function() end
    return options
  end
  return dialog
end
package.preload["ui/widget/confirmbox"] = function() return stub_widget("confirmbox") end
package.preload["ui/widget/buttondialog"] = function() return stub_widget("buttondialog") end
package.preload["ui/widget/textviewer"] = function() return stub_widget("textviewer") end
package.preload["json"] = function()
  return { decode = function() return {} end }
end
package.preload["ui/widget/menu"] = function()
  local menu = {}
  function menu:new(options)
    options = options or {}
    options.__kind = "menu"
    options.switched = {}
    function options:switchItemTable(title, items)
      self.switched[#self.switched + 1] = { title = title, items = items }
    end
    return options
  end
  return menu
end
package.preload["ui/network/manager"] = function()
  return {
    isOnline = function() return true end,
    willRerunWhenOnline = function(_, func) func() end,
  }
end
package.preload["ui/uimanager"] = function()
  return {
    show = function(_, widget) shown[#shown + 1] = widget end,
    close = function() end,
    forceRePaint = function() end,
    -- Records every invalidation the plugin asks for, so a harness can assert
    -- which region a screen swap claims. The real UIManager turns a call with
    -- no region into the whole screen (_refresh), which is what the repaint
    -- harness models; a record is kept here so nothing else has to guess.
    setDirty = function(_, widget, refreshtype, region)
      dirty[#dirty + 1] = { widget = widget, mode = refreshtype, region = region }
    end,
  }
end
package.preload["ui/widget/container/widgetcontainer"] = function()
  return { extend = function(_, object) return object end }
end
package.preload["ffi/util"] = function()
  return {
    -- Faithful to KOReader's 'T' (frontend/ffi/util.lua template): the
    -- substitutions go to string.gsub as the replacement value, exactly as
    -- they do on the device. That is what raised
    --   ./luajit: ./ffi/util.lua:779: invalid replacement value (a function)
    -- and killed the process, so the harness has to reproduce it. A stub that
    -- formats its arguments would report this crash class as fixed while the
    -- device still dies.
    template = function(text, ...)
      local values = { ... }
      -- KOReader also accepts a single table of substitutions.
      if type(values[1]) == "table" then values = values[1] end
      -- The callback returns the value it was given, so a function, a table or
      -- a userdata substitution makes gsub itself raise
      -- "invalid replacement value (a function)" - the device crash. Numbers
      -- are converted by gsub, which is why a series index still prints.
      return (text:gsub("%%(%d+)", function(index)
        return values[tonumber(index)]
      end))
    end,
  }
end
package.preload["libs/libkoreader-lfs"] = function()
  return { attributes = function() return nil end, mkdir = function() return true end }
end
package.preload["logger"] = function()
  -- Warnings are recorded instead of printed so a harness can assert on them
  -- without polluting the key=value output these harnesses parse.
  return {
    dbg = function() end,
    info = function() end,
    err = function() end,
    warn = function(...)
      local parts = {}
      for index = 1, select("#", ...) do
        parts[#parts + 1] = tostring((select(index, ...)))
      end
      logs[#logs + 1] = table.concat(parts, " ")
    end,
  }
end
package.preload["util"] = function()
  return { urlEncode = function(value) return tostring(value) end }
end
package.preload["gettext"] = function()
  -- KOReader's gettext module is a table with a __call metamethod, not a bare
  -- function, so both the callable form and .ngettext keep working.
  local gettext = setmetatable({}, { __call = function(_, text) return text end })
  gettext.ngettext = function(single, plural, count) return count == 1 and single or plural end
  return gettext
end
package.preload["socket.http"] = function() return { request = function() return 1, 200 end } end
package.preload["socket"] = function() return { skip = function(_, ...) return ... end } end
package.preload["ltn12"] = function()
  return { sink = { table = function() end, file = function() end } }
end
package.preload["socketutil"] = function()
  return { set_timeout = function() end, reset_timeout = function() end }
end

_G.G_reader_settings = {
  readSetting = function() return nil end,
  saveSetting = function() end,
}

-- ------------------------------------------------------- page renderer stubs
-- lighthouse_page.lua composes KOReader's layout widgets into one screen. The
-- stubs below reproduce the parts the renderer depends on - a widget is a table
-- whose children are appended to it, getSize is a number pair, and painting
-- records nothing - so the harness can build a whole page and inspect its shape
-- without a framebuffer.
package.preload["ffi/blitbuffer"] = function()
  -- The e-ink palette the heatmap shades with. Values are the Color8 greys
  -- KOReader defines; the renderer only passes them to paintRect.
  return {
    COLOR_WHITE = 0xFF,
    COLOR_GRAY_E = 0xEE,
    COLOR_LIGHT_GRAY = 0xCC,
    COLOR_GRAY = 0xAA,
    COLOR_DARK_GRAY = 0x88,
    COLOR_BLACK = 0x00,
  }
end
package.preload["ui/gesturerange"] = function()
  local gestures = {}
  function gestures:new(options)
    options = options or {}
    return options
  end
  return gestures
end
package.preload["ui/widget/widget"] = function()
  local Widget = {}
  Widget.__index = Widget
  function Widget:extend(subclass)
    subclass = subclass or {}
    setmetatable(subclass, self)
    self.__index = self
    return subclass
  end
  function Widget:new(options)
    options = options or {}
    setmetatable(options, { __index = self })
    if options.init then options:init() end
    return options
  end
  function Widget:getSize() return { w = 0, h = 0 } end
  function Widget:paintTo(bb, x, y) self.__painted = { x = x, y = y } end
  function Widget:free() end
  return Widget
end
package.preload["ui/widget/container/inputcontainer"] = function()
  local Widget = require("ui/widget/widget")
  local InputContainer = Widget:extend{}
  function InputContainer:init()
    self.key_events = self.key_events or {}
    self.ges_events = self.ges_events or {}
  end
  function InputContainer:handleEvent() return true end
  return InputContainer
end
-- Layout containers: children are appended to the container table itself, which
-- is what a group is in KOReader (group[#group + 1] = widget). A horizontal
-- group is as tall as its tallest child and as wide as all of them; a vertical
-- group is as wide as its widest child and as tall as all of them. Like the
-- real classes, a container keeps the size it measured until resetLayout
-- clears it, so a tree that changes after being measured has to say so.
local function layout_container(kind, stacks)
  return function()
    local group = {}
    group.__kind = kind
    function group:new(options)
      options = options or {}
      setmetatable(options, { __index = group })
      options.__kind = kind
      return options
    end
    function group:getSize()
      if self._size then return self._size end
      local width, height = 0, 0
      for index = 1, #self do
        local size = self[index] and self[index]:getSize() or { w = 0, h = 0 }
        width = stacks and math.max(width, size.w or 0) or (width + (size.w or 0))
        height = stacks and (height + (size.h or 0)) or math.max(height, size.h or 0)
      end
      self._size = self.dimen or { w = width, h = height }
      return self._size
    end
    function group:resetLayout()
      self._size = nil
      for index = 1, #self do
        local child = self[index]
        if child and child.resetLayout then child:resetLayout() end
      end
    end
    function group:paintTo(bb, x, y)
      self.__painted = { x = x, y = y }
      for index = 1, #self do
        if self[index] and self[index].paintTo then self[index]:paintTo(bb, x, y) end
      end
    end
    return group
  end
end
package.preload["ui/widget/verticalgroup"] = layout_container("verticalgroup", true)
package.preload["ui/widget/horizontalgroup"] = layout_container("horizontalgroup", false)
package.preload["ui/widget/container/leftcontainer"] = layout_container("leftcontainer")
package.preload["ui/widget/container/rightcontainer"] = layout_container("rightcontainer")
-- A spacer is a fixed width with no children; the page uses it for gutters and
-- for the blank space above the footer.
local function span_stub(kind)
  local span = { __kind = kind }
  function span:new(options)
    options = options or {}
    options.__kind = kind
    setmetatable(options, { __index = span })
    return options
  end
  function span:getSize()
    local width = tonumber(self.width) or 0
    return { w = width, h = width }
  end
  function span:paintTo() end
  return span
end
package.preload["ui/widget/verticalspan"] = function() return span_stub("verticalspan") end
package.preload["ui/widget/horizontalspan"] = function() return span_stub("horizontalspan") end
package.preload["ui/widget/linewidget"] = function()
  local line = {}
  function line:new(options)
    options = options or {}
    options.__kind = "linewidget"
    setmetatable(options, { __index = line })
    return options
  end
  function line:getSize() return self.dimen or { w = 0, h = 0 } end
  function line:paintTo(bb, x, y) self.__painted = { x = x, y = y } end
  return line
end




assert(type(plugin_root) == "string" and plugin_root ~= "", "plugin root not set by prelude")

local Outbox = require("lighthouse_outbox")
local Sync = require("lighthouse_sync")

local passed, failed = 0, 0

local function check(condition, message)
    if not condition then error(message or "check failed", 2) end
end

local function equal(actual, expected, message)
    if actual ~= expected then
        error(string.format("%s: expected %s, got %s", message or "value",
            tostring(expected), tostring(actual)), 2)
    end
end

local function test(name, fn)
    local ok, err = xpcall(fn, function(e) return debug.traceback(e, 2) end)
    if ok then
        passed = passed + 1
        print("PASS " .. name)
    else
        failed = failed + 1
        print("FAIL " .. name)
        print("  " .. tostring(err):gsub("\n", "\n  "))
    end
end

local function new_settings(store)
    store = store or {}
    local settings = {}
    function settings:readSetting(key) return store[key] end
    function settings:saveSetting(key, value) store[key] = value end
    function settings:nilOrTrue(key) return store[key] ~= false end
    return settings, store
end

local function list_contains(list, item)
    for index = 1, #list do
        if list[index] == item then return true end
    end
    return false
end

local function list_equals(list, expected)
    if type(list) ~= "table" or #list ~= #expected then return false end
    for index = 1, #expected do
        if list[index] ~= expected[index] then return false end
    end
    return true
end

local function annotation(text, note, datetime, page, chapter)
    return {
        text = text or "quote",
        note = note or "",
        datetime = datetime or "2026-01-01 10:00:00",
        pageno = page or 1,
        chapter = chapter or "Chapter 1",
    }
end

local function book_record(path, text, note, datetime, page, chapter)
    return {
        book_path = path,
        title = "Book " .. path,
        authors = "Author",
        percent_finished = 0.5,
        annotations = { annotation(text, note, datetime, page, chapter) },
    }
end

-- ---------------------------------------------------------------------------
-- Content fingerprint and successful-POST gating
-- ---------------------------------------------------------------------------

test("fingerprint.same_length_text", function()
    local first = book_record("/library/book.epub", "alpha", "note1")
    local second = book_record("/library/book.epub", "alphx", "note1")
    check(Sync.highlightFingerprint(first) ~= Sync.highlightFingerprint(second),
        "same-length text changes must change the fingerprint")
end)

test("fingerprint.same_length_note", function()
    local first = book_record("/library/book.epub", "alpha", "note1")
    local second = book_record("/library/book.epub", "alpha", "note2")
    check(Sync.highlightFingerprint(first) ~= Sync.highlightFingerprint(second),
        "same-length note changes must change the fingerprint")
end)

test("fingerprint.unambiguous_field_boundaries", function()
    local first = book_record("/library/book.epub", "ab", "c")
    local second = book_record("/library/book.epub", "a", "bc")
    check(Sync.highlightFingerprint(first) ~= Sync.highlightFingerprint(second),
        "text/note field boundaries must be unambiguous")
end)

test("fingerprint.chapter_change", function()
    local first = book_record("/library/book.epub", "alpha", "note1", nil, 1, "Chapter 1")
    local second = book_record("/library/book.epub", "alpha", "note1", nil, 1, "Chapter 2")
    check(Sync.highlightFingerprint(first) ~= Sync.highlightFingerprint(second),
        "a chapter change must change the fingerprint")
end)

test("fingerprint.page_change", function()
    local first = book_record("/library/book.epub", "alpha", "note1", nil, 1)
    local second = book_record("/library/book.epub", "alpha", "note1", nil, 2)
    check(Sync.highlightFingerprint(first) ~= Sync.highlightFingerprint(second),
        "a page change must change the fingerprint")
end)

test("fingerprint.older_datetime_change", function()
    local first = book_record("/library/book.epub", "alpha", "note1")
    first.annotations = {
        annotation("old", "", "2025-01-01 10:00:00"),
        annotation("new", "", "2025-01-02 10:00:00"),
    }
    local second = book_record("/library/book.epub", "alpha", "note1")
    second.annotations = {
        annotation("old", "", "2025-01-01 11:00:00"),
        annotation("new", "", "2025-01-02 10:00:00"),
    }
    check(Sync.highlightFingerprint(first) ~= Sync.highlightFingerprint(second),
        "a non-newest annotation's datetime change must change the fingerprint")
end)

test("fingerprint.stable_entry_order", function()
    local first = book_record("/library/book.epub", "alpha", "note1")
    first.annotations = {
        annotation("first", "", "2025-01-01 10:00:00"),
        annotation("second", "", "2025-01-02 10:00:00"),
    }
    local second = book_record("/library/book.epub", "alpha", "note1")
    second.annotations = {
        annotation("second", "", "2025-01-02 10:00:00"),
        annotation("first", "", "2025-01-01 10:00:00"),
    }
    equal(Sync.highlightFingerprint(first), Sync.highlightFingerprint(second),
        "the same entries in a different order must have a stable fingerprint")
end)

local function make_client(fail_at)
    local client = { posts = 0, timeouts = {}, fail_at = fail_at }
    function client.isConfigured() return true end
    function client.postJson(_, path, body, timeout)
        client.posts = client.posts + 1
        client.timeouts[#client.timeouts + 1] = timeout
        if client.fail_at and client.posts == client.fail_at then
            return nil, "timeout"
        end
        return '{"success":true}', nil
    end
    return client
end

local function sync_deps(settings, client)
    return {
        config = {},
        Client = client,
        JSON = { encode = function() return "{}" end },
        settings = settings,
        logger = { info = function() end },
    }
end

test("sync.same_length_text_resyncs", function()
    local settings = new_settings()
    local client = make_client()
    local deps = sync_deps(settings, client)
    local ok, reason = Sync.syncBookHighlights(deps,
        book_record("/sync/book.epub", "alpha", "note1"), {})
    check(ok and reason == "synced", "baseline sync must post")
    local changed_ok, changed_reason = Sync.syncBookHighlights(deps,
        book_record("/sync/book.epub", "alphx", "note1"), {})
    check(changed_ok and changed_reason == "synced",
        "same-length text edit must be synced again (got " .. tostring(changed_reason) .. ")")
    equal(client.posts, 2, "updated text must produce a second POST")
end)

test("sync.same_length_note_resyncs", function()
    local settings = new_settings()
    local client = make_client()
    local deps = sync_deps(settings, client)
    local ok, reason = Sync.syncBookHighlights(deps,
        book_record("/sync/book.epub", "alpha", "note1"), {})
    check(ok and reason == "synced", "baseline sync must post")
    local changed_ok, changed_reason = Sync.syncBookHighlights(deps,
        book_record("/sync/book.epub", "alpha", "note2"), {})
    check(changed_ok and changed_reason == "synced",
        "same-length note edit must be synced again (got " .. tostring(changed_reason) .. ")")
    equal(client.posts, 2, "updated note must produce a second POST")
end)

test("sync.unchanged_and_force", function()
    local settings = new_settings()
    local client = make_client()
    local deps = sync_deps(settings, client)
    local record = book_record("/sync/book.epub", "alpha", "note1")
    local first_ok, first_reason = Sync.syncBookHighlights(deps, record, {})
    check(first_ok and first_reason == "synced", "first sync must post")
    local same_ok, same_reason = Sync.syncBookHighlights(deps, record, {})
    check(same_ok and same_reason == "unchanged", "unchanged sync must be suppressed")
    equal(client.posts, 1, "unchanged sync must not POST")
    local forced_ok, forced_reason = Sync.syncBookHighlights(deps, record, { force = true })
    check(forced_ok and forced_reason == "synced", "manual force must POST")
    equal(client.posts, 2, "forced sync must POST again")
end)

test("sync.failed_post_then_retry", function()
    local settings = new_settings()
    local client = make_client(1)
    local deps = sync_deps(settings, client)
    local record = book_record("/sync/book.epub", "alpha", "note1")
    local failed_ok, failed_reason, failed_count = Sync.syncBookHighlights(deps, record, {})
    check(failed_ok == false and failed_reason == "timeout", "failed POST must report the error")
    equal(failed_count, 0, "failed POST must not count annotations")
    local map = settings:readSetting("lighthouse_synced_highlights")
    check(type(map) ~= "table" or map["/sync/book.epub"] == nil,
        "a failed POST must not store a fingerprint")
    local retry_ok, retry_reason = Sync.syncBookHighlights(deps, record, {})
    check(retry_ok and retry_reason == "synced", "the record must retry and sync")
    equal(client.posts, 2, "retry must POST again")
end)

test("sync.legacy_fingerprint_refreshes_once", function()
    local settings = new_settings()
    local client = make_client()
    local deps = sync_deps(settings, client)
    local record = book_record("/sync/book.epub", "alpha", "note1")
    settings:saveSetting("lighthouse_synced_highlights", {
        ["/sync/book.epub"] = "1:2026-01-01 10:00:00:10",
    })
    local first_ok, first_reason = Sync.syncBookHighlights(deps, record, {})
    check(first_ok and first_reason == "synced", "legacy fingerprint must allow one refresh")
    local again_ok, again_reason = Sync.syncBookHighlights(deps, record, {})
    check(again_ok and again_reason == "unchanged", "refreshed fingerprint must suppress repeats")
end)

-- ---------------------------------------------------------------------------
-- Outbox retention and flush cleanup
-- ---------------------------------------------------------------------------

test("outbox.retains_101_distinct_paths_across_reload", function()
    local settings, store = new_settings()
    local paths = {}
    for index = 1, 101 do
        paths[index] = string.format("/library/book-%03d.epub", index)
        Outbox.enqueue(settings, paths[index])
    end
    equal(Outbox.count(settings), 101, "all distinct pending paths must be retained")
    local reloaded = new_settings(store)
    local list = Outbox.list(reloaded)
    equal(#list, 101, "retained paths must survive a settings reload")
    equal(list[1], paths[1], "the oldest path must not be evicted")
    equal(list[101], paths[101], "the newest path must remain last")
end)

test("outbox.deduplicates_and_preserves_order", function()
    local settings = new_settings()
    for _, path in ipairs({ "/a.epub", "/b.epub", "/a.epub", "/c.epub", "/b.epub" }) do
        Outbox.enqueue(settings, path)
    end
    check(list_equals(Outbox.list(settings), { "/a.epub", "/b.epub", "/c.epub" }),
        "enqueue must preserve first-seen order and remove duplicates")
end)

local function offline_deps(settings, sidecar)
    return {
        config = {},
        Client = { isConfigured = function() return true end },
        settings = settings,
        logger = { info = function() end },
        NetworkMgr = { isOnline = function() return true end },
        Sidecar = sidecar,
    }
end

test("flush.unreadable_sidecar_stays_queued", function()
    local settings = new_settings()
    Outbox.enqueue(settings, "/books/unreadable.epub")
    local reads, calls = 0, 0
    local sidecar = {
        bookExists = function() return true end,
        read = function()
            reads = reads + 1
            return nil, "malformed"
        end,
    }
    local flushed, remaining = Sync.flushHighlightOutbox(offline_deps(settings, sidecar), {},
        function() calls = calls + 1; return true, "synced", 1 end)
    equal(reads, 1, "the queued existing book must be inspected")
    equal(calls, 0, "an unreadable sidecar must not be sent")
    equal(flushed, 0, "an unreadable record is not a flush")
    equal(remaining, 1, "an unreadable existing book must stay queued")
    equal(Outbox.list(settings)[1], "/books/unreadable.epub", "the retained path must remain")
end)

test("flush.healthy_paths_progress_after_unreadable", function()
    local settings = new_settings()
    Outbox.enqueue(settings, "/books/unreadable.epub")
    Outbox.enqueue(settings, "/books/healthy.epub")
    Outbox.enqueue(settings, "/books/empty.epub")
    local synced = {}
    local sidecar = {
        bookExists = function() return true end,
        read = function(path)
            if path == "/books/unreadable.epub" then return nil, "malformed" end
            if path == "/books/empty.epub" then
                return { book_path = path, annotations = {} }, nil
            end
            return book_record(path, "quote", "note"), nil
        end,
    }
    local flushed, remaining = Sync.flushHighlightOutbox(offline_deps(settings, sidecar), {},
        function(record) synced[#synced + 1] = record.book_path; return true, "synced", 1 end)
    equal(flushed, 1, "the later healthy book must flush")
    equal(remaining, 1, "only the unreadable book should remain queued")
    equal(#synced, 1, "only the healthy book must be sent")
    equal(synced[1], "/books/healthy.epub", "the healthy path must progress after the failure")
    check(list_equals(Outbox.list(settings), { "/books/unreadable.epub" }),
        "confirmed empty cleanup must not clear the unreadable path")
end)

test("flush.empty_and_deleted_book_cleanup", function()
    local settings = new_settings()
    Outbox.enqueue(settings, "/books/empty.epub")
    Outbox.enqueue(settings, "/books/deleted.epub")
    local reads, calls = 0, 0
    local sidecar = {
        bookExists = function(path) return path ~= "/books/deleted.epub" end,
        read = function()
            reads = reads + 1
            return { book_path = "/books/empty.epub", annotations = {} }, nil
        end,
    }
    local flushed, remaining = Sync.flushHighlightOutbox(offline_deps(settings, sidecar), {},
        function() calls = calls + 1; return true, "synced", 1 end)
    equal(flushed, 0, "empty or deleted records must not count as flushed")
    equal(remaining, 0, "confirmed empty and deleted paths must be cleared")
    equal(reads, 1, "only the existing book needs its sidecar read")
    equal(calls, 0, "empty records must not be sent")
end)

test("flush.unreadable_then_recovery", function()
    local settings = new_settings()
    Outbox.enqueue(settings, "/books/recover.epub")
    local readable = false
    local sidecar = {
        bookExists = function() return true end,
        read = function(path)
            if not readable then return nil, "malformed" end
            return book_record(path, "quote", "note"), nil
        end,
    }
    local deps = offline_deps(settings, sidecar)
    local first_flushed, first_remaining = Sync.flushHighlightOutbox(deps, {},
        function() return true, "synced", 1 end)
    equal(first_remaining, 1, "the first failed read must remain queued")
    readable = true
    local flushed, remaining = Sync.flushHighlightOutbox(deps, {},
        function() return true, "synced", 1 end)
    equal(flushed, 1, "a recovered sidecar must sync")
    equal(remaining, 0, "a recovered path must leave the queue")
end)

-- ---------------------------------------------------------------------------
-- Wi-Fi reconnect: at most three inspected per flush, scheduler yield,
-- stop on failure, rechecks, coalescing and finite progress.
-- ---------------------------------------------------------------------------

local scheduled = {}

local function run_next_scheduled()
    local item = table.remove(scheduled, 1)
    check(item ~= nil, "expected a scheduled callback")
    local ok, err = pcall(item.callback)
    if not ok then error("scheduled callback raised: " .. tostring(err), 2) end
    return item
end

local function drain_scheduled(max_steps)
    local steps = 0
    while #scheduled > 0 do
        steps = steps + 1
        if steps > (max_steps or 200) then
            error("scheduler did not terminate within " .. tostring(max_steps or 200) .. " callbacks", 2)
        end
        run_next_scheduled()
    end
    return steps
end

local function wifi_setup(paths, options)
    options = options or {}
    scheduled = {}
    local settings, store = new_settings()
    _G.G_reader_settings = settings
    if options.auto_sync == false then store.lighthouse_auto_sync_highlights = false end
    for index = 1, #paths do Outbox.enqueue(settings, paths[index]) end

    local state = {
        online = options.online ~= false,
        reads = 0,
        posts = 0,
        timeouts = {},
        read_paths = {},
        post_paths = {},
        fail_after = options.fail_after,
        post_failures = options.post_failures or {},
        unreadable = options.unreadable or {},
    }

    local UIManager = require("ui/uimanager")
    function UIManager.scheduleIn(_, seconds, callback)
        scheduled[#scheduled + 1] = { seconds = seconds, callback = callback }
        return true
    end
    function UIManager.nextTick(_, callback)
        scheduled[#scheduled + 1] = { seconds = 0, callback = callback }
        return true
    end

    local Sidecar = require("lighthouse_sidecar")
    function Sidecar.bookExists() return true end
    function Sidecar.read(path)
        state.reads = state.reads + 1
        state.read_paths[#state.read_paths + 1] = path
        if state.unreadable[path] then return nil, "malformed" end
        return book_record(path, "quote for " .. path, "note"), nil
    end

    local NetworkMgr = require("ui/network/manager")
    function NetworkMgr.isOnline() return state.online end

    local Client = require("lighthouse_client")
    function Client.isConfigured() return true end
    function Client.postJson(_, path, body, timeout)
        state.posts = state.posts + 1
        state.post_paths[#state.post_paths + 1] = path
        state.timeouts[#state.timeouts + 1] = timeout
        if state.fail_after and state.posts > state.fail_after then
            return nil, "timeout"
        end
        if state.post_failures[state.posts] then
            return nil, state.post_failures[state.posts]
        end
        return '{"success":true}', nil
    end

    local JSON = require("json")
    function JSON.encode() return "{}" end

    local LightHouse = assert(loadfile(plugin_root .. "/main.lua"))()
    return LightHouse, settings, state, store
end

test("wifi.first_batch_inspects_at_most_three", function()
    local paths = {}
    for index = 1, 7 do paths[index] = string.format("/wifi/healthy-%d.epub", index) end
    local LightHouse, settings, state = wifi_setup(paths)
    LightHouse:onNetworkConnected()
    if #scheduled > 0 then run_next_scheduled() end
    equal(state.reads, 3, "the first reconnect flush must inspect at most three paths")
    equal(Outbox.count(settings), 4, "the remaining four paths must stay queued")
    check(#scheduled > 0, "a healthy batch must yield the remainder through the UI scheduler")
end)

test("wifi.multi_batch_drain_through_scheduler", function()
    local paths = {}
    for index = 1, 7 do paths[index] = string.format("/wifi/drain-%d.epub", index) end
    local LightHouse, settings, state = wifi_setup(paths)
    LightHouse:onNetworkConnected()
    local steps = drain_scheduled(100)
    check(steps >= 2, "seven healthy paths must drain in several scheduled batches")
    equal(state.reads, 7, "each pending path must be inspected exactly once")
    equal(state.posts, 7, "every healthy pending book must post once")
    equal(Outbox.count(settings), 0, "a full successful drain must empty the outbox")
end)

test("wifi.automatic_timeout_is_short", function()
    local LightHouse, _, state = wifi_setup({ "/wifi/timeout.epub" })
    LightHouse:onNetworkConnected()
    if #scheduled > 0 then run_next_scheduled() end
    check(#state.timeouts > 0, "the reconnect sync must send one request")
    for index = 1, #state.timeouts do
        check(state.timeouts[index] and state.timeouts[index] <= 5,
            "automatic reconnect timeout must be short (got " .. tostring(state.timeouts[index]) .. ")")
    end
end)

test("wifi.network_failure_stops_and_retains_pending", function()
    local paths = {}
    for index = 1, 5 do paths[index] = string.format("/wifi/failing-%d.epub", index) end
    local LightHouse, settings, state = wifi_setup(paths, { fail_after = 1 })
    LightHouse:onNetworkConnected()
    if #scheduled > 0 then run_next_scheduled() end
    equal(state.posts, 2, "a network failure must stop the batch after the first failed POST")
    equal(state.reads, 2, "paths after the failure must not be inspected in the same pass")
    equal(Outbox.count(settings), 4, "the failed path and untouched paths must remain queued")
    equal(#scheduled, 0, "a failed network pass must stop instead of looping")
end)

test("wifi.coalesces_duplicate_callbacks", function()
    local paths = {}
    for index = 1, 5 do paths[index] = string.format("/wifi/duplicate-%d.epub", index) end
    local LightHouse = wifi_setup(paths)
    LightHouse:onNetworkConnected()
    LightHouse:onNetworkConnected()
    equal(#scheduled, 1, "duplicate reconnect notifications must share one pending callback")
end)

test("wifi.rechecks_auto_sync_on_callback", function()
    local paths = {}
    for index = 1, 6 do paths[index] = string.format("/wifi/autosync-%d.epub", index) end
    local LightHouse, _, state, store = wifi_setup(paths)
    LightHouse:onNetworkConnected()
    local reads_before, posts_before = state.reads, state.posts
    store.lighthouse_auto_sync_highlights = false
    check(#scheduled > 0, "a reconnect callback must be pending before its auto-sync recheck")
    run_next_scheduled()
    equal(state.reads, reads_before,
        "a scheduled reconnect callback must recheck the auto-sync setting")
    equal(state.posts, posts_before,
        "auto-sync turned off before the callback must not post")
end)

test("wifi.rechecks_connectivity_on_callback", function()
    local paths = {}
    for index = 1, 6 do paths[index] = string.format("/wifi/offline-%d.epub", index) end
    local LightHouse, settings, state = wifi_setup(paths)
    LightHouse:onNetworkConnected()
    local reads_before, posts_before = state.reads, state.posts
    state.online = false
    check(#scheduled > 0, "a reconnect callback must be pending before its connectivity recheck")
    run_next_scheduled()
    equal(state.reads, reads_before, "a scheduled reconnect callback must recheck connectivity")
    equal(state.posts, posts_before, "an offline callback must not send")
    check(Outbox.count(settings) > 0, "offline paths must stay queued")
end)

test("wifi.finite_progress_with_unreadable_records", function()
    local paths = {
        "/wifi/unreadable-1.epub",
        "/wifi/unreadable-2.epub",
        "/wifi/unreadable-3.epub",
        "/wifi/healthy-after-unreadable.epub",
    }
    local LightHouse, settings, state = wifi_setup(paths, {
        unreadable = {
            ["/wifi/unreadable-1.epub"] = true,
            ["/wifi/unreadable-2.epub"] = true,
            ["/wifi/unreadable-3.epub"] = true,
        },
    })
    LightHouse:onNetworkConnected()
    local steps = drain_scheduled(30)
    check(steps > 0, "the reconnect pass must run scheduled work")
    equal(state.posts, 1, "the healthy path after unreadable paths must still sync once")
    equal(Outbox.count(settings), 3, "unreadable records must remain queued after the finite pass")
    check(state.reads <= 8, "the pass must not cycle through unreadable records indefinitely")
    check(list_contains(Outbox.list(settings), paths[4]) == false,
        "the healthy path must leave the queue")
end)

test("wifi.invalid_json_at_head_does_not_block_healthy_book", function()
    local paths = { "/wifi/invalid-json.epub", "/wifi/healthy-after-invalid-json.epub" }
    local LightHouse, settings, state = wifi_setup(paths, {
        post_failures = { [1] = "invalid_json" },
    })
    LightHouse:onNetworkConnected()
    drain_scheduled(20)
    equal(state.reads, 2, "a record-local invalid_json must not stop inspection of the next path")
    equal(state.posts, 2, "the healthy path after invalid_json must POST")
    equal(Outbox.count(settings), 1, "the record-local failure must remain queued")
    equal(Outbox.list(settings)[1], paths[1], "the failed path must stay at the head")
end)

test("wifi.http_413_at_head_does_not_block_healthy_book", function()
    local paths = { "/wifi/http-413.epub", "/wifi/healthy-after-http-413.epub" }
    local LightHouse, settings, state = wifi_setup(paths, {
        post_failures = { [1] = "http_413" },
    })
    LightHouse:onNetworkConnected()
    drain_scheduled(20)
    equal(state.reads, 2, "a record-local http_413 must not stop inspection of the next path")
    equal(state.posts, 2, "the healthy path after http_413 must POST")
    equal(Outbox.count(settings), 1, "the record-local failure must remain queued")
    equal(Outbox.list(settings)[1], paths[1], "the failed path must stay at the head")
end)

test("wifi.record_payload_rejections_do_not_block_healthy_book", function()
    for _, reason in ipairs({ "http_400", "http_422" }) do
        local paths = { "/wifi/" .. reason .. ".epub", "/wifi/healthy-after-" .. reason .. ".epub" }
        local LightHouse, settings, state = wifi_setup(paths, {
            post_failures = { [1] = reason },
        })
        LightHouse:onNetworkConnected()
        drain_scheduled(20)
        equal(state.reads, 2, reason .. " must not stop inspection of the next path")
        equal(state.posts, 2, "the healthy path after " .. reason .. " must POST")
        equal(Outbox.count(settings), 1, reason .. " must remain queued")
    end
end)

test("wifi.blocking_errors_still_stop_batch", function()
    for _, reason in ipairs({
        "http_401", "http_403", "http_429", "http_500", "http_503",
        "network_error: timeout", "timeout", "html_response", "http_404",
    }) do
        local paths = { "/wifi/blocked.epub", "/wifi/untouched-after-block.epub" }
        local LightHouse, settings, state = wifi_setup(paths, {
            post_failures = { [1] = reason },
        })
        LightHouse:onNetworkConnected()
        if #scheduled > 0 then run_next_scheduled() end
        equal(state.reads, 1, reason .. " must stop before inspecting the next path")
        equal(state.posts, 1, reason .. " must not POST the next path")
        equal(Outbox.count(settings), 2, reason .. " must retain every pending path")
        equal(#scheduled, 0, reason .. " must stop instead of looping")
    end
end)

test("wifi.late_online_during_initial_delay_runs_callback", function()
    local LightHouse, settings, state = wifi_setup(
        { "/wifi/late-online.epub" }, { online = false })
    LightHouse:onNetworkConnected()
    equal(#scheduled, 1, "an offline event must still arm the delayed callback")
    state.online = true
    drain_scheduled(20)
    equal(state.reads, 1, "the callback must recheck connectivity and inspect the queued path")
    equal(state.posts, 1, "the queued path must sync once connectivity arrives")
    equal(Outbox.count(settings), 0, "the synced path must leave the queue")
end)

test("wifi.disabled_auto_sync_does_nothing", function()
    local LightHouse, settings, state = wifi_setup(
        { "/wifi/disabled-1.epub", "/wifi/disabled-2.epub" }, { auto_sync = false })
    LightHouse:onNetworkConnected()
    drain_scheduled(20)
    equal(state.reads, 0, "auto-sync disabled must not inspect paths")
    equal(state.posts, 0, "auto-sync disabled must not send")
    equal(Outbox.count(settings), 2, "disabled auto-sync must leave the queue")
end)

test("wifi.offline_does_nothing", function()
    local LightHouse, settings, state = wifi_setup(
        { "/wifi/offline-1.epub", "/wifi/offline-2.epub" }, { online = false })
    LightHouse:onNetworkConnected()
    drain_scheduled(20)
    equal(state.reads, 0, "offline reconnect hook must inspect no sidecar")
    equal(state.posts, 0, "offline reconnect hook must not send")
    equal(Outbox.count(settings), 2, "offline reconnect hook must leave the queue")
end)

local function home_fixture(records, disabled)
    local app, settings, state, store = wifi_setup({}, { online = false })
    store.lighthouse_recent_searches = { "Jane Austen" }
    store.lighthouse_next_volume_prompt = not disabled
    local files = {}
    for _, item in ipairs(records) do files[item.book_path] = true end
    require("lighthouse_sidecar").bookExists = function(path) return files[path] == true end
    function app:localRecordsWithLive(force) state.rescan = state.rescan or force; return records end
    function app:openBookFile(path) state.open = path end
    function app:openBookDetails(entry) state.details = entry.book_id end
    function app:openLibrary(opts) state.library = opts end
    function app:fetchSessions() error("offline request") end
    function app:prefetchCoverIds() error("offline cover request") end
    local menu = {}
    app:addToMainMenu(menu)
    local first = menu.lighthouse.sub_item_table[1]
    equal(first.text, "Home", "first menu action")
    first.callback()
    local function find(kind)
        for _, panel in ipairs(app.page.panels) do
            if panel.action and panel.action.kind == kind then return panel.action end
        end
    end
    local function tap(kind) app.page:run(assert(find(kind), "missing " .. kind)) end
    return app, state, files, tap, find
end

local function volume(path, number, progress, modified)
    return { title = path, book_path = path, series = "Peak", series_index = number,
        percent_finished = progress, modified = modified, book_id = number, authors = "N. Mori" }
end

test("home.offline_reading_back_and_stale_paths", function()
    local row = volume("active.epub", 1, 0.42, 100)
    local app, state, files, tap = home_fixture({ row })
    tap("last_opened")
    equal(state.open, row.book_path)
    state.open = nil
    tap("current_reading")
    equal(app.last_page_model.title, "Currently reading")
    files[row.book_path] = nil
    tap("open_book")
    equal(state.open, nil)
    equal(state.details, 1)
    app.page:onBack()
    equal(app.last_page_model.title, "Lighthouse")
    row.book_id = nil
    tap("last_opened")
    tap("problem_action")
    check(state.rescan, "missing unknown book must offer rescan")
end)

test("home.unique_next_only", function()
    local rows = { volume("one.epub", 1, 1, 100), volume("two.epub", 2, 0, 1) }
    local app, state, files, tap, find = home_fixture(rows)
    tap("series_next")
    equal(state.open, "two.epub")
    state.open = nil
    rows[3] = volume("other.epub", 2, 0, 2)
    tap("series_next")
    equal(state.open, nil)
    check(state.library and state.library.series_name == "Peak", "ambiguous next needs review")
    rows[3] = nil
    files["two.epub"] = nil
    tap("series_next")
    equal(state.details, 2)
    equal(state.open, nil)
    rows[2].series = "Other"
    app:showHome()
    check(not find("series_next"), "unmatched row hidden")
    rows[2].series = "Peak"
    local _, _, _, _, disabled = home_fixture(rows, true)
    check(not disabled("series_next"), "disabled suggestions hidden")
end)

test("home.personal_discover_and_back", function()
    local app, state, files, tap, find = home_fixture({})
    tap("quick_discover")
    equal(app.last_page_model.title, "Quick Discover")
    local filters = app.last_page_model.blocks[2]
    equal(filters.cols, 2)
    equal(#filters.chips, 4)
    check(find("open_keyboard_search") and find("run_recent_search"), "personal search controls")
    app.page:onBack()
    equal(app.last_page_model.title, "Lighthouse")
    tap("quick_discover")
    tap("run_recent_search")
    equal(state.library.query, "Jane Austen")
    equal(state.library.mode, "books")
end)

test("home.no_skipped_fractional_volume", function()
    local rows = { volume("one.epub", 1, 1, 100), volume("two.epub", 2, 0, 1), volume("bridge.epub", 1.5, 0, 5) }
    local app, state, files, tap = home_fixture(rows)
    tap("series_next")
    check(state.open ~= "two.epub", "must not skip a known earlier volume")
end)

test("home.geometry_focus_and_paging", function()
    local screen = require("device").screen
    local width, height, scale = screen.getWidth, screen.getHeight, screen.scaleBySize
    for _, size in ipairs({ {600,800,1}, {480,600,1}, {1080,1440,2} }) do
        screen.getWidth = function() return size[1] end
        screen.getHeight = function() return size[2] end
        screen.scaleBySize = function(_, n) return n * size[3] end
        local rows = { volume("one.epub", 1, 1, 100), volume("two.epub", 2, 0, 1) }
        for i = 1, 16 do rows[#rows + 1] = volume("active" .. i, i+2, 0.1, 100+i) end
        local app, state, files, tap = home_fixture(rows)
        local function fits()
            check(app.page:getSize().h <= size[2], app.last_page_model.title .. " clipped")
            for _, panel in ipairs(app.page.focus_panels) do
                check(panel:getSize().h >= 48 * size[3], "small control " .. panel.action.kind)
            end
        end
        fits()
        app.page:onNextItem()
        app.page:onSelectItem()
        equal(state.open, "active16")
        tap("quick_discover")
        fits()
        app.page:onBack()
        tap("current_reading")
        fits()
        app.page:onSwipe(nil, { direction = "west" })
        equal(app.last_page_model.pager.page, 2)
        fits()
        app.page:onBack()
        equal(app.last_page_model.title, "Lighthouse")
    end
    screen.getWidth, screen.getHeight, screen.scaleBySize = width, height, scale
end)

print(string.format("SUMMARY passed=%d failed=%d", passed, failed))
if failed > 0 then os.exit(1) end
