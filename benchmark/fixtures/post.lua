init = function(args)
  wrk.method = "POST"
  wrk.body = string.rep("a", tonumber(args[1]))
end

request = function()
  return wrk.format()
end
