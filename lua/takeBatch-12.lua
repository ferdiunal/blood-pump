--[[
  Takes several jobs at once. This is not one of BullMQ's scripts, but it runs
  them, together with the one for groups, as a single step.

  Input:
    KEYS[1]     key prefix
    KEYS[2..12] keys of moveToActive
    ARGV[1]     options of moveToActive
    ARGV[2...]  arguments for groups, whose operation is "next"
  Output:
    what groups returned, then what moveToActive did, once per job. Unless there
    are too few jobs for a batch, the last one says why there was no other.
]]
--@function groups groups-1.lua
--@function moveToActive moveToActive-11.lua

local now = ARGV[6]
local admission = groups({KEYS[1]}, {unpack(ARGV, 2)})
local isShort, take = admission[4] == 1, admission[5]
local reply = {admission}
if isShort and take == 0 then return reply end
for _ = 1, math.max(take, 1) do
  local taken = moveToActive({unpack(KEYS, 2)}, {KEYS[1], now, ARGV[1]})
  reply[#reply + 1] = taken
  if type(taken[1]) ~= "table" then break end
end
return reply
