--[[
  Finds the active jobs that are locked with a token: those that a worker took
  in a round trip whose reply it never saw. This is not one of BullMQ's scripts.

  Input:
    KEYS[1] active key
    ARGV[1] key prefix
    ARGV[2] lock token
  Output:
    id, job hash, id, job hash, ...
]]
local rcall = redis.call
local found = {}
for _, id in ipairs(rcall("LRANGE", KEYS[1], 0, -1)) do
  if rcall("GET", ARGV[1] .. id .. ":lock") == ARGV[2] then
    found[#found + 1] = id
    found[#found + 1] = rcall("HGETALL", ARGV[1] .. id)
  end
end
return found
