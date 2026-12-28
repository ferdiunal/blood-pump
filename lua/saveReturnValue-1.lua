--[[
  Stores a return value of a job that is still being processed. This is not one
  of BullMQ's scripts.

  Input:
    KEYS[1] job key
    ARGV[1] token of its lock, or '0' if it has none
    ARGV[2] value as JSON
  Output:
     0 stored
    -1 the job does not exist
    -2 it is not locked
    -6 another worker has locked it
]]
local rcall = redis.call
if rcall("EXISTS", KEYS[1]) == 0 then return -1 end
if ARGV[1] ~= "0" then
  local token = rcall("GET", KEYS[1] .. ":lock")
  if not token then return -2 end
  if token ~= ARGV[1] then return -6 end
end
rcall("HSET", KEYS[1], "returnvalue", ARGV[2])
return 0
