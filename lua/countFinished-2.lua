--[[
  Counts the jobs that have completed or failed since an event. This is not one
  of BullMQ's scripts.

  Input:
    KEYS[1] events stream key
    KEYS[2] meta key
    ARGV[1] id of the event to start after, or a time in milliseconds
    ARGV[2] milliseconds that share a count
    ARGV[3] how many events to look at
  Output:
    [1] id of the last event looked at, or ARGV[1]
    [2] 1 if there may be more
    [3] time in milliseconds before which events are missing, or 0
    [4] start of a period, completed, failed, start of the next one, ...
]]
local rcall = redis.call
local after, period, most = ARGV[1], tonumber(ARGV[2]), tonumber(ARGV[3])

local function timeOf(id) return tonumber(string.match(id, "^%d+")) end

local missing = 0
local first = rcall("XRANGE", KEYS[1], "-", "+", "COUNT", 1)[1]
if first and timeOf(first[1]) > timeOf(after)
    and rcall("XLEN", KEYS[1]) >= (tonumber(rcall("HGET", KEYS[2], "opts.maxLenEvents")) or 10000) then
  missing = timeOf(first[1])
end

local last, counts = after, {}
-- Redis before 6.2 cannot leave out the start of a range itself.
local entries = rcall("XRANGE", KEYS[1], after, "+", "COUNT", most + 1)
for _, entry in ipairs(entries) do
  last = entry[1]
  if last ~= after then
    local fields, kind = entry[2], nil
    for i = 1, #fields, 2 do
      if fields[i] == "event" then
        kind = fields[i + 1]
        break
      end
    end
    if kind == "completed" or kind == "failed" then
      local start = timeOf(last)
      start = start - start % period
      if counts[#counts - 2] ~= start then
        counts[#counts + 1] = start
        counts[#counts + 1] = 0
        counts[#counts + 1] = 0
      end
      local at = kind == "completed" and #counts - 1 or #counts
      counts[at] = counts[at] + 1
    end
  end
end
return {last, #entries > most and 1 or 0, missing, counts}
