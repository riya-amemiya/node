local request_batch

init = function(args)
  local length = tonumber(args[2])
  if length > 0 then
    wrk.method = "POST"
    wrk.body = string.rep("a", length)
  end
  local requests = {}
  for i = 1, tonumber(args[1]) do
    requests[i] = wrk.format()
  end
  request_batch = table.concat(requests)
end

request = function()
  return request_batch
end
