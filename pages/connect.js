// Both screens use the same view events. Pages never connects to a provider.
function connectPreview(chain = false, patient = false) {
  if (window.nodeRoom) {
    const url = new URL('/session', location.href);
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    url.search = chain ? '?chain=1' : patient ? '?patient=1' : '';
    return new WebSocket(url);
  }
  const room = createBrowserRoom(chain, patient);
  const deliver = (data) => queueMicrotask(() => client.onmessage({ data: JSON.stringify(data) }));
  const client = {
    readyState: 1,
    send(data) {
      deliver(room.turn(JSON.parse(data)));
    },
  };
  deliver(room.view());
  setInterval(() => {
    if (room.expire()) deliver(room.view());
  }, 2000);
  return client;
}
