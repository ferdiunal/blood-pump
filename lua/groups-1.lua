--[[
  Groups, which BullMQ's own scripts know nothing about.

  Jobs of a group wait in a list of their own. Before a worker asks for a job,
  this script hands those whose turn it is over to the queue's wait list, in the
  same transaction. While it waits there or runs, such a job is "admitted" and
  counts towards the concurrency of its group.

  A group with waiting jobs is in exactly one of these places, unless it is
  paused:
    rotation  its turn comes once those before it had theirs
    maxed     as many of its jobs are running as may
    limited   rate limited until the time given by the score
    gathering too few jobs for a batch, until the time given by the score

  Input:
    KEYS[1] key prefix
    ARGV[1] operation, see the end of this file
    ARGV[...] its arguments
]]
local rcall = redis.call
local prefix = KEYS[1]
local waitKey = prefix .. "wait"
local activeKey = prefix .. "active"
local delayedKey = prefix .. "delayed"
local markerKey = prefix .. "marker"
local own = prefix .. "blood:"
local rotationKey = own .. "rotation"
local maxedKey = own .. "maxed"
local limitedKey = own .. "limited"
local gatheringKey = own .. "gathering"
local pausedKey = own .. "paused"
-- Group of each admitted job, and how many of them each group has.
local admittedKey = own .. "admitted"
local runningKey = own .. "running"
-- Settings of single groups.
local concurrencyKey = own .. "concurrency"
local limitsKey = own .. "limits"
local sequenceKey = own .. "sequence"

-- What the counter of a group that was rate limited by hand is set to.
local LIMITED_BY_HAND = 9007199254740991

local function jobsKey(group) return own .. "jobs:" .. group end
local function limiterKey(group) return own .. "limiter:" .. group end

local function addMarker()
  if rcall("HEXISTS", prefix .. "meta", "paused") == 0 then
    rcall("ZADD", markerKey, 0, "0")
  end
end

local function emit(...)
  local max = tonumber(rcall("HGET", prefix .. "meta", "opts.maxLenEvents")) or 10000
  rcall("XADD", prefix .. "events", "MAXLEN", "~", max, "*", ...)
end

-- The group a job belongs to, its priority there, and all of the job's options.
local function groupOf(jobId)
  local text = rcall("HGET", prefix .. jobId, "opts")
  if not text then return nil end
  local options = cjson.decode(text)
  local group = options["group"]
  if type(group) ~= "table" or not group["id"] or group["id"] == "" then return nil end
  return tostring(group["id"]), tonumber(group["priority"]) or 0, options
end

-- Takes the group out of wherever it waits.
local function withdraw(group)
  rcall("ZREM", rotationKey, group)
  rcall("SREM", maxedKey, group)
  rcall("ZREM", limitedKey, group)
  rcall("ZREM", gatheringKey, group)
end

-- Puts a group that is nowhere at the end of the rotation if it has any jobs.
local function rotate(group)
  if rcall("EXISTS", jobsKey(group)) == 1 and rcall("SISMEMBER", pausedKey, group) == 0 then
    rcall("ZADD", rotationKey, rcall("INCR", sequenceKey), group)
  end
end

-- Lets the group into the rotation after something changed in its favour.
local function reconsider(group)
  local changed = rcall("SREM", maxedKey, group) + rcall("ZREM", limitedKey, group) + rcall("ZREM", gatheringKey, group)
  if changed > 0 then rotate(group) end
  return changed > 0
end

local function isPlaced(group)
  return rcall("ZSCORE", rotationKey, group) or rcall("SISMEMBER", maxedKey, group) == 1 or
    rcall("ZSCORE", limitedKey, group)
end

-- Adds a waiting job to its group, before or after those of the same priority.
local function enqueue(group, priority, jobId, first)
  local offset = rcall("INCR", sequenceKey) % 0x80000000
  if first then offset = -offset end
  rcall("ZADD", jobsKey(group), priority * 0x100000000 + 0x80000000 + offset, jobId)
  rcall("ZREM", gatheringKey, group)
  if not isPlaced(group) then rotate(group) end
end

-- Ends the admission of a job, which may let another one of its group in.
local function release(jobId)
  local group = rcall("HGET", admittedKey, jobId)
  if not group then return end
  rcall("HDEL", admittedKey, jobId)
  if rcall("HINCRBY", runningKey, group, -1) <= 0 then rcall("HDEL", runningKey, group) end
  if rcall("SREM", maxedKey, group) == 1 then
    rotate(group)
    addMarker()
  end
end

-- [[release]], unless the job has gone to another worker.
local function releaseOwn(jobId, token)
  local lock = rcall("GET", prefix .. jobId .. ":lock")
  if not lock or lock == token then release(jobId) end
end

-- Moves delayed jobs that are due to their group. BullMQ's scripts would put
-- them in the wait list.
local function promote(now)
  for _, jobId in ipairs(rcall("ZRANGEBYSCORE", delayedKey, 0, (now + 1) * 0x1000 - 1, "LIMIT", 0, 1000)) do
    local group, priority = groupOf(jobId)
    if group then
      rcall("ZREM", delayedKey, jobId)
      rcall("HSET", prefix .. jobId, "delay", 0)
      enqueue(group, priority, jobId, false)
      emit("event", "waiting", "jobId", jobId, "prev", "delayed")
    end
  end
end

-- Looks at the next jobs in the wait list, up to `limit`, and sends those that
-- belong in a group there. Returns how many remain, how many of them in a row
-- have the same group as the first, and which one that is ('' for none).
local function sweep(limit)
  local misplaced, kept, run, first = {}, 0, 0, ""
  while kept < limit and #misplaced < 1000 do
    local jobId = rcall("LINDEX", waitKey, -1 - kept)
    if not jobId then break end
    local group, priority = groupOf(jobId)
    if group and rcall("HEXISTS", admittedKey, jobId) == 0 then
      rcall("LREM", waitKey, -1, jobId)
      misplaced[#misplaced + 1] = {group, priority, jobId}
    else
      if kept == 0 then first = group or "" end
      if run == kept and (group or "") == first then run = run + 1 end
      kept = kept + 1
    end
  end
  -- Each goes before the last one, so the first one must come last.
  for i = #misplaced, 1, -1 do enqueue(misplaced[i][1], misplaced[i][2], misplaced[i][3], true) end
  return kept, run, first
end

-- How many more jobs of the group may start. If none, it is put aside.
local function room(group, wanted, now, concurrency, max)
  local own_concurrency = tonumber(rcall("HGET", concurrencyKey, group)) or concurrency
  if own_concurrency > 0 then
    local left = own_concurrency - (tonumber(rcall("HGET", runningKey, group)) or 0)
    if left <= 0 then
      rcall("SADD", maxedKey, group)
      return 0
    end
    wanted = math.min(wanted, left)
  end
  local used = tonumber(rcall("GET", limiterKey(group))) or 0
  local ttl = used > 0 and rcall("PTTL", limiterKey(group)) or 0
  -- In its last instant the counter is still there. Counting on would leave the
  -- next period without an end, and so without a limit.
  if used > 0 and ttl <= 0 then rcall("DEL", limiterKey(group)) end
  if ttl > 0 and (used >= LIMITED_BY_HAND or (max > 0 and used >= max)) then
    rcall("ZADD", limitedKey, now + ttl, group)
    return 0
  end
  if max > 0 then wanted = math.min(wanted, ttl > 0 and max - used or max) end
  return wanted
end

-- When the group's oldest job has waited long enough for a batch to fill.
local function gatheredBy(group, timeout)
  if timeout == 0 then return nil end
  local oldest
  for _, jobId in ipairs(rcall("ZRANGE", jobsKey(group), 0, 999)) do
    local added = tonumber(rcall("HGET", prefix .. jobId, "timestamp"))
    if added and (not oldest or added < oldest) then oldest = added end
  end
  return (oldest or 0) + timeout
end

local function returnToRotation(key, now)
  for _, group in ipairs(rcall("ZRANGEBYSCORE", key, 0, now, "LIMIT", 0, 1000)) do
    rcall("ZREM", key, group)
    rotate(group)
  end
end

local function earliest(key)
  local first = rcall("ZRANGE", key, 0, 0, "WITHSCORES")
  if first[2] and first[2] ~= "inf" then return tonumber(first[2]) end
  return nil
end

local operations = {}

-- Moves a job that was just added to the wait list on to its group.
--   lifo      '1' if it was added last in, first out
--   max       most waiting jobs of the group, or 0
--   timestamp of the job that was added, which may have been a duplicate
-- Returns 1, 0 if there is no such job, or -100 if the group is full.
function operations.park(lifo, max, timestamp)
  local first = lifo == "1"
  local jobId = rcall("LINDEX", waitKey, first and -1 or 0)
  if not jobId then return 0 end
  local group, priority = groupOf(jobId)
  if not group or rcall("HEXISTS", admittedKey, jobId) == 1 then return 0 end
  local jobKey = prefix .. jobId
  rcall("LREM", waitKey, first and -1 or 1, jobId)
  if tonumber(max) > 0 and rcall("ZCARD", jobsKey(group)) >= tonumber(max) and
    rcall("HGET", jobKey, "timestamp") == timestamp then
    local deduplication = rcall("HGET", jobKey, "deid")
    if deduplication and rcall("GET", prefix .. "de:" .. deduplication) == jobId then
      rcall("DEL", prefix .. "de:" .. deduplication)
    end
    rcall("DEL", jobKey, jobKey .. ":logs")
    emit("event", "removed", "jobId", jobId, "prev", "waiting")
    return -100
  end
  enqueue(group, priority, jobId, first)
  return 1
end

-- Ends the admission of a finished job and admits those whose turn it is.
--   jobId, token   the job to release, or ''
--   wanted         how many jobs the worker is about to take
--   now
--   concurrency    per group, or 0
--   max, duration  rate limit per group, or 0
--   queueMax       the worker's rate limit for the queue, or 0
--   least          the smallest batch to take
--   timeout        how long jobs wait at most for such a batch to fill, or 0
--   single         '1' if all jobs of a batch must have the same group, or none.
--                  Without that, `least` is only for jobs without a group.
--   overdue        '1' if jobs without a group have waited that long
-- Returns the ids admitted, when to try again (0 for unknown), whether groups
-- have jobs that may not start yet, 1 if there are jobs without a group but too
-- few, and how many jobs a batch may take from the wait list.
function operations.next(jobId, token, wanted, now, concurrency, max, duration, queueMax, least, timeout, single, overdue)
  wanted, now, max, least = tonumber(wanted), tonumber(now), tonumber(max), tonumber(least)
  single = single == "1"
  local running = rcall("LLEN", activeKey)
  if jobId ~= "" then
    releaseOwn(jobId, token)
    running = running - 1
  end
  if wanted == 0 then return {{}, 0, 0, 0, 0} end

  local meta = rcall("HMGET", prefix .. "meta", "paused", "concurrency", "max")
  if meta[1] then return {{}, 0, 0, 0, 0} end
  if meta[2] then wanted = math.min(wanted, tonumber(meta[2]) - running) end
  queueMax = tonumber(meta[3]) or tonumber(queueMax)
  if queueMax > 0 and rcall("PTTL", prefix .. "limiter") > 0 then
    wanted = math.min(wanted, queueMax - (tonumber(rcall("GET", prefix .. "limiter")) or 0))
  end
  if wanted <= 0 then return {{}, 0, 0, 0, 0} end

  -- Jobs without a group go first.
  promote(now)
  local ready = rcall("ZCARD", prefix .. "prioritized") + rcall("ZCOUNT", delayedKey, 0, (now + 1) * 0x1000 - 1)
  local kept, run, group = sweep(math.max(wanted, least))
  -- Jobs that were admitted before, but not taken.
  if single and group ~= "" then return {{}, 0, 0, 0, math.min(wanted, run)} end
  if single and run < kept then
    ready = run
  elseif kept < rcall("LLEN", waitKey) then
    ready = kept
  else
    ready = ready + kept
  end
  local short = ready > 0 and ready < least and overdue ~= "1"
  if not short and (ready >= wanted or (ready > 0 and single)) then
    return {{}, 0, 0, 0, math.min(wanted, ready)}
  end
  if not (short and single) then wanted = wanted - ready end

  returnToRotation(limitedKey, now)
  returnToRotation(gatheringKey, now)
  local gathers = single and least > 1
  local admitted = {}
  while wanted > 0 do
    local group = rcall("ZRANGE", rotationKey, 0, 0)[1]
    if group then
      rcall("ZREM", rotationKey, group)
    elseif not gathers then
      -- Only workers that want full batches wait for them.
      group = rcall("ZRANGE", gatheringKey, 0, 0)[1]
      if group then rcall("ZREM", gatheringKey, group) end
    end
    if not group then break end
    local limit = rcall("HGET", limitsKey, group)
    local groupMax, groupDuration = max, duration
    if limit then
      local colon = string.find(limit, ":")
      groupMax, groupDuration = tonumber(string.sub(limit, 1, colon - 1)), string.sub(limit, colon + 1)
    end
    local size = rcall("ZCARD", jobsKey(group))
    local due = gathers and size < least and (gatheredBy(group, tonumber(timeout)) or math.huge) or 0
    if size > 0 and due > now then
      rcall("ZADD", gatheringKey, due == math.huge and "+inf" or due, group)
    elseif size > 0 then
      local count = room(group, single and math.min(wanted, size) or 1, now, tonumber(concurrency), groupMax)
      if count > 0 then
        for _, id in ipairs(rcall("ZRANGE", jobsKey(group), 0, count - 1)) do
          rcall("ZREM", jobsKey(group), id)
          -- Whoever removed the job may not have known about groups.
          if rcall("EXISTS", prefix .. id) == 1 then
            admitted[#admitted + 1] = id
            wanted = wanted - 1
            rcall("HSET", admittedKey, id, group)
            rcall("HINCRBY", runningKey, group, 1)
            if groupMax > 0 and rcall("INCR", limiterKey(group)) == 1 then
              rcall("PEXPIRE", limiterKey(group), groupDuration)
            end
          end
        end
        rotate(group)
        if single and #admitted > 0 then break end
      end
    end
  end
  -- Workers take from the end of the wait list. Whatever a batch that must not
  -- mix groups has left there stays behind.
  if single then
    for i = #admitted, 1, -1 do rcall("RPUSH", waitKey, admitted[i]) end
  else
    for _, id in ipairs(admitted) do rcall("LPUSH", waitKey, id) end
  end

  -- Unless they need their own batch, groups make up for the missing jobs.
  if not single and #admitted > 0 then short = false end
  local take = short and #admitted or ready + #admitted
  local limitedUntil, gatheringUntil = earliest(limitedKey), earliest(gatheringKey)
  local again = math.min(limitedUntil or math.huge, gatheringUntil or math.huge)
  if short then again = math.min(again, math.floor((earliest(delayedKey) or math.huge) / 0x1000)) end
  local waiting = rcall("EXISTS", rotationKey, maxedKey, limitedKey, gatheringKey) > 0
  return {admitted, again == math.huge and 0 or again, waiting and 1 or 0, short and 1 or 0, take}
end

-- Ends the admission of a job if a script before has ended its active state,
-- and with that its lock.
function operations.left(jobId)
  if rcall("EXISTS", prefix .. jobId .. ":lock") == 0 then release(jobId) end
  return 1
end

-- Sends a job that a worker has just taken back to the front of its group.
--   jobId, token
--   limit   rate limit the group for this many milliseconds, or 0
--   now
--   force   '1' to send it back even if it was admitted
--   counted '1' if the queue's rate limit counted the job
-- Returns 1, or 0 if the worker may keep the job.
operations["return"] = function(jobId, token, limit, now, force, counted)
  if force ~= "1" and rcall("HEXISTS", admittedKey, jobId) == 1 then return 0 end
  local jobKey = prefix .. jobId
  local lock = rcall("GET", jobKey .. ":lock")
  if not lock then return -2 end
  if lock ~= token then return -6 end
  local group, priority = groupOf(jobId)
  if not group then return 0 end
  if rcall("LREM", activeKey, 1, jobId) == 0 then return -3 end
  rcall("DEL", jobKey .. ":lock")
  rcall("SREM", prefix .. "stalled", jobId)
  rcall("HINCRBY", jobKey, "ats", -1)
  if counted == "1" and (tonumber(rcall("GET", prefix .. "limiter")) or 0) > 0 then
    rcall("DECR", prefix .. "limiter")
  end
  release(jobId)
  if tonumber(limit) > 0 then operations.limit(group, limit, now) end
  enqueue(group, priority, jobId, true)
  emit("event", "waiting", "jobId", jobId, "prev", "active")
  addMarker()
  return 1
end

-- Rate limits a group for a number of milliseconds.
function operations.limit(group, duration, now)
  rcall("SET", limiterKey(group), LIMITED_BY_HAND, "PX", duration)
  if rcall("SISMEMBER", pausedKey, group) == 0 then
    withdraw(group)
    rcall("ZADD", limitedKey, tonumber(now) + tonumber(duration), group)
  end
  return 1
end

-- Milliseconds until a group's rate limit ends, or until its period does if at
-- least max jobs have started.
function operations.ttl(group, max)
  local used = tonumber(rcall("GET", limiterKey(group))) or 0
  if used < math.max(tonumber(max), 1) then return 0 end
  return math.max(rcall("PTTL", limiterKey(group)), 0)
end

function operations.pause(group)
  if rcall("SADD", pausedKey, group) == 0 then return 0 end
  withdraw(group)
  return 1
end

function operations.resume(group)
  if rcall("SREM", pausedKey, group) == 0 then return 0 end
  rotate(group)
  addMarker()
  return 1
end

-- Changes ('' removes) a setting of a group: concurrency or limits.
function operations.set(setting, group, value)
  local key = own .. setting
  if value == "" then rcall("HDEL", key, group) else rcall("HSET", key, group, value) end
  if reconsider(group) then addMarker() end
  return 1
end

-- Moves a job from its group to the wait list, where BullMQ's scripts find it.
local function expose(jobId)
  local group = groupOf(jobId)
  if not group or rcall("ZREM", jobsKey(group), jobId) == 0 then return 0 end
  if rcall("EXISTS", jobsKey(group)) == 0 then withdraw(group) end
  rcall("LPUSH", waitKey, jobId)
  return 1
end

-- To be called before a job is removed.
function operations.forget(jobId)
  -- Jobs of a scheduler cannot be.
  if rcall("HEXISTS", prefix .. jobId, "rjk") == 1 then return 0 end
  return expose(jobId)
end

-- To be called before a scheduler is replaced, and with it its next job.
function operations.reschedule(scheduler)
  local due = rcall("ZSCORE", prefix .. "repeat", scheduler)
  return due and expose("repeat:" .. scheduler .. ":" .. due) or 0
end

function operations.holds(jobId)
  local group = groupOf(jobId)
  return group and rcall("ZSCORE", jobsKey(group), jobId) and 1 or 0
end

local function eachGroup(visit)
  for _, place in ipairs({{rotationKey, "waiting"}, {limitedKey, "limited"}, {gatheringKey, "gathering"}}) do
    for _, group in ipairs(rcall("ZRANGE", place[1], 0, -1)) do visit(group, place[2]) end
  end
  for _, group in ipairs(rcall("SMEMBERS", maxedKey)) do visit(group, "maxed") end
  for _, group in ipairs(rcall("SMEMBERS", pausedKey)) do visit(group, "paused") end
end

-- {id, status, waiting, running, concurrency, rate limit, end of the status},
-- the last three empty if there is none.
local function describe(group, status)
  local place = status == "limited" and limitedKey or status == "gathering" and gatheringKey
  return {
    group,
    status,
    rcall("ZCARD", jobsKey(group)),
    tonumber(rcall("HGET", runningKey, group)) or 0,
    rcall("HGET", concurrencyKey, group) or "",
    rcall("HGET", limitsKey, group) or "",
    place and rcall("ZSCORE", place, group) or "",
  }
end

-- Describes every group.
function operations.list()
  local result, seen = {}, {}
  local function add(group, status)
    seen[group] = true
    result[#result + 1] = describe(group, status)
  end
  eachGroup(add)
  -- The last jobs of a group may be running.
  for _, group in ipairs(rcall("HKEYS", runningKey)) do
    if not seen[group] then add(group, "idle") end
  end
  return result
end

function operations.describe(group)
  local status = "idle"
  if rcall("SISMEMBER", pausedKey, group) == 1 then
    status = "paused"
  elseif rcall("ZSCORE", rotationKey, group) then
    status = "waiting"
  elseif rcall("SISMEMBER", maxedKey, group) == 1 then
    status = "maxed"
  elseif rcall("ZSCORE", limitedKey, group) then
    status = "limited"
  elseif rcall("ZSCORE", gatheringKey, group) then
    status = "gathering"
  end
  return describe(group, status)
end

function operations.jobs(group, first, last)
  return rcall("ZRANGE", jobsKey(group), first, last)
end

-- How many waiting jobs of a group have each of the priorities.
function operations.priorities(group, ...)
  local counts = {}
  for i, priority in ipairs({...}) do
    local from = tonumber(priority) * 0x100000000
    counts[i] = rcall("ZCOUNT", jobsKey(group), from, from + 0xffffffff)
  end
  return counts
end

-- Moves all grouped jobs to the wait list, where BullMQ's scripts find them.
function operations.flatten()
  eachGroup(function(group)
    local jobs = rcall("ZRANGE", jobsKey(group), 0, -1)
    for i = 1, #jobs, 5000 do rcall("LPUSH", waitKey, unpack(jobs, i, math.min(i + 4999, #jobs))) end
    rcall("DEL", jobsKey(group))
  end)
  rcall("DEL", rotationKey, maxedKey, limitedKey, gatheringKey)
  return 1
end

-- Forgets everything about groups except for their waiting jobs.
function operations.clear()
  rcall("DEL", rotationKey, maxedKey, limitedKey, gatheringKey, pausedKey, admittedKey, runningKey, concurrencyKey,
    limitsKey, sequenceKey)
  return 1
end

-- Ends the admission of jobs that other clients took out of the active state.
-- Returns how many there were.
function operations.repair()
  local admitted = rcall("HGETALL", admittedKey)
  if #admitted == 0 then return 0 end
  local present = {}
  for _, jobId in ipairs(rcall("LRANGE", activeKey, 0, -1)) do present[jobId] = true end
  -- Admitted jobs enter at the end of the wait list.
  for _, jobId in ipairs(rcall("LRANGE", waitKey, -1000, -1)) do present[jobId] = true end
  local released = 0
  for i = 1, #admitted, 2 do
    if not present[admitted[i]] then
      release(admitted[i])
      released = released + 1
    end
  end
  return released
end

local operation = operations[ARGV[1]]
return operation(unpack(ARGV, 2))
