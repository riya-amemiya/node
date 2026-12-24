local request_batch

init = function(args)
  local requests = {}
  for i = 1, tonumber(args[1]) do
    requests[i] = wrk.format()
  end
  request_batch = table.concat(requests)
end

request = function()
  return request_batch
end
